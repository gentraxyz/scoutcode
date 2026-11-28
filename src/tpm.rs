//! This PC's TPM, as a way to verify the account (the server's side is src/lib/tpm.ts). A TPM's endorsement key (EK)
//! is made in the chip and certified by its maker, so it can't be copied or made up, and the server lets each one
//! verify a single account.
//!
//! Proving the TPM is really here is TPM 2.0 credential activation, through Windows' Platform Crypto Provider:
//!  1. `Attestation::begin` reads the EK (public key and certificates) and makes an attestation key (AK) in the TPM.
//!  2. The server checks the EK's certificates up to a TPM maker, and encrypts a secret to the EK, bound to the AK's
//!     name (TPM2_MakeCredential).
//!  3. `Attestation::activate` has the TPM decrypt it (TPM2_ActivateCredential), which only the TPM that holds that EK
//!     and that AK can do. The AK is deleted again when the `Attestation` is dropped.
//!
//! Windows only lets administrators use the EK, so `verify` runs steps 1 and 3 in a copy of Scout started elevated
//! (`Scout.exe tpm-helper <dir>`, one UAC prompt), which talks to this one through files in a folder of ~/.scoutcode.
//! Reading the EK, for `device_id`, needs no rights.

use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// How long each side waits for the other: the user has to answer Windows' prompt in this time.
const WAIT: Duration = Duration::from_secs(120);

/// What the server needs to challenge this TPM, as `tpm-challenge` takes it.
pub struct Request {
    /// The EK's RSA modulus and exponent, big-endian.
    pub ek_modulus: Vec<u8>,
    pub ek_exponent: Vec<u8>,
    /// DER certificates: the EK's, and any intermediate certificates Windows has for it.
    pub ek_certs: Vec<Vec<u8>>,
    /// The AK's TPMT_PUBLIC.
    pub ak_public: Vec<u8>,
}

/// Which TPM this is, without asking it for anything else: the SHA-256 of its EK's modulus, in hex. The server keys
/// devices the same way.
pub fn device_id() -> Result<String, String> {
    let (modulus, _) = imp::ek_public()?;
    Ok(hex(&Sha256::digest(&modulus)))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub use imp::Attestation;

/// Writes so the other side never reads half a file.
fn put(path: PathBuf, text: &str) -> Result<(), String> {
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, text).and_then(|_| std::fs::rename(&tmp, &path)).map_err(|e| e.to_string())
}

/// Waits for `name` in `dir`, or for `error.txt` there, while `alive` says the other side is still going.
fn wait_for(dir: &Path, name: &str, alive: &dyn Fn() -> bool) -> Result<String, String> {
    let start = Instant::now();
    loop {
        if let Ok(text) = std::fs::read_to_string(dir.join(name)) {
            return Ok(text.trim().to_string());
        }
        if let Ok(e) = std::fs::read_to_string(dir.join("error.txt")) {
            return Err(e.trim().to_string());
        }
        if !dir.is_dir() || !alive() {
            return Err("The TPM check stopped before it finished.".into());
        }
        if start.elapsed() > WAIT {
            return Err("The TPM check took too long. Try again.".into());
        }
        std::thread::sleep(Duration::from_millis(150));
    }
}

/// The elevated copy: `Scout.exe tpm-helper <dir>`. Makes the AK, hands over what the server needs, opens the
/// challenge, and exits, which deletes the AK.
pub fn serve_helper(dir: &Path) {
    let run = || -> Result<(), String> {
        let (att, req) = Attestation::begin()?;
        let request = json!({
            "ekModulus": B64.encode(&req.ek_modulus),
            "ekExponent": B64.encode(&req.ek_exponent),
            "ekCerts": req.ek_certs.iter().map(|c| B64.encode(c)).collect::<Vec<_>>(),
            "akPublic": B64.encode(&req.ak_public),
        });
        put(dir.join("request.json"), &request.to_string())?;
        let challenge = wait_for(dir, "challenge.txt", &|| true)?;
        let blob = B64.decode(challenge).map_err(|_| "The server sent a bad challenge.".to_string())?;
        put(dir.join("answer.txt"), &B64.encode(att.activate(&blob)?))
    };
    if let Err(e) = run() {
        let _ = put(dir.join("error.txt"), &e);
    }
}

/// Verifies the signed-in account with this PC's TPM: starts the elevated copy and passes the server's challenge
/// between them. Returns the account's limits afterwards.
pub fn verify(cfg: &crate::config::Config) -> Result<crate::api::UsageInfo, String> {
    let mut id = [0u8; 8];
    getrandom::fill(&mut id).map_err(|e| e.to_string())?;
    let dir = crate::config::home().join(format!("tpm-{}", hex(&id)));
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let result = (|| {
        let helper = imp::run_elevated(&dir)?;
        let alive = || helper.running();
        let mut body: Value = serde_json::from_str(&wait_for(&dir, "request.json", &alive)?).map_err(|e| e.to_string())?;
        body["action"] = json!("tpm-challenge");
        let reply = crate::api::usage_post(cfg, &body).map_err(|e| e.message)?;
        let (Some(cid), Some(credential)) = (reply.pointer("/tpmChallenge/id").and_then(Value::as_str), reply.pointer("/tpmChallenge/credential").and_then(Value::as_str))
        else {
            return Err("This server can't verify with a TPM yet.".to_string());
        };
        put(dir.join("challenge.txt"), credential)?;
        let secret = wait_for(&dir, "answer.txt", &alive)?;
        crate::api::usage_action(cfg, &json!({ "action": "tpm-activate", "id": cid, "secret": secret })).map_err(|e| e.message)
    })();
    let _ = std::fs::remove_dir_all(&dir);
    result
}

#[cfg(windows)]
mod imp {
    use super::Request;
    use windows::Win32::Security::Cryptography::*;
    use windows::Win32::Security::OBJECT_SECURITY_INFORMATION;
    use windows::core::{HSTRING, PCWSTR, w};

    const NO_TPM: &str = "Scout couldn't use this PC's TPM";

    fn err(what: &str, e: windows::core::Error) -> String {
        format!("{NO_TPM} ({what}: {} {:#x})", e.message(), e.code().0)
    }

    struct Provider(NCRYPT_PROV_HANDLE);

    impl Drop for Provider {
        fn drop(&mut self) {
            let _ = unsafe { NCryptFreeObject(self.0.into()) };
        }
    }

    fn provider() -> Result<Provider, String> {
        let mut h = NCRYPT_PROV_HANDLE::default();
        unsafe { NCryptOpenStorageProvider(&mut h, MS_PLATFORM_CRYPTO_PROVIDER, 0) }.map_err(|e| err("no Platform Crypto Provider", e))?;
        Ok(Provider(h))
    }

    fn property(h: NCRYPT_HANDLE, name: PCWSTR) -> windows::core::Result<Vec<u8>> {
        let mut size = 0u32;
        unsafe { NCryptGetProperty(h, name, None, &mut size, OBJECT_SECURITY_INFORMATION(0)) }?;
        let mut buf = vec![0u8; size as usize];
        unsafe { NCryptGetProperty(h, name, Some(&mut buf), &mut size, OBJECT_SECURITY_INFORMATION(0)) }?;
        buf.truncate(size as usize);
        Ok(buf)
    }

    /// The EK's modulus and exponent, from its BCRYPT_RSAKEY_BLOB.
    fn ek_from(p: &Provider) -> Result<(Vec<u8>, Vec<u8>), String> {
        let blob = property(p.0.into(), NCRYPT_PCP_EKPUB_PROPERTY).map_err(|e| err("reading the endorsement key", e))?;
        let u32_at = |i: usize| blob.get(i..i + 4).map(|b| u32::from_le_bytes(b.try_into().unwrap()) as usize);
        let (Some(exp_len), Some(mod_len)) = (u32_at(8), u32_at(12)) else { return Err(format!("{NO_TPM} (its endorsement key is malformed)")) };
        let exp = blob.get(24..24 + exp_len).ok_or(format!("{NO_TPM} (its endorsement key is malformed)"))?;
        let modulus = blob.get(24 + exp_len..24 + exp_len + mod_len).ok_or(format!("{NO_TPM} (its endorsement key is malformed)"))?;
        Ok((modulus.to_vec(), exp.to_vec()))
    }

    pub fn ek_public() -> Result<(Vec<u8>, Vec<u8>), String> {
        ek_from(&provider()?)
    }

    /// The certificates in a certificate store a PCP property hands out (as an HCERTSTORE), DER.
    fn certs(p: &Provider, name: PCWSTR, out: &mut Vec<Vec<u8>>) {
        let mut handle = [0u8; size_of::<usize>()];
        let mut size = 0u32;
        if unsafe { NCryptGetProperty(p.0.into(), name, Some(&mut handle), &mut size, OBJECT_SECURITY_INFORMATION(0)) }.is_err() {
            return;
        }
        let store = HCERTSTORE(usize::from_ne_bytes(handle) as *mut _);
        if store.0.is_null() {
            return;
        }
        let mut ctx: *mut CERT_CONTEXT = std::ptr::null_mut();
        loop {
            ctx = unsafe { CertEnumCertificatesInStore(store, (!ctx.is_null()).then_some(ctx as *const _)) };
            if ctx.is_null() {
                break;
            }
            let c = unsafe { &*ctx };
            let der = unsafe { std::slice::from_raw_parts(c.pbCertEncoded, c.cbCertEncoded as usize) }.to_vec();
            if !out.contains(&der) {
                out.push(der);
            }
        }
        let _ = unsafe { CertCloseStore(Some(store), 0) };
    }

    /// An attestation key made for one verification, deleted from the TPM when dropped.
    pub struct Attestation {
        // Dropped after the key: fields drop in order, and Drop below deletes the key first.
        key: NCRYPT_KEY_HANDLE,
        _provider: Provider,
    }

    impl Drop for Attestation {
        fn drop(&mut self) {
            // Deleting frees the handle too.
            let _ = unsafe { NCryptDeleteKey(self.key, 0) };
        }
    }

    /// The elevated copy of Scout, while it runs.
    pub struct Helper(windows::Win32::Foundation::HANDLE);

    impl Helper {
        pub fn running(&self) -> bool {
            use windows::Win32::Foundation::WAIT_TIMEOUT;
            let state = unsafe { windows::Win32::System::Threading::WaitForSingleObject(self.0, 0) };
            state == WAIT_TIMEOUT
        }
    }

    impl Drop for Helper {
        fn drop(&mut self) {
            let _ = unsafe { windows::Win32::Foundation::CloseHandle(self.0) };
        }
    }

    /// Starts `Scout.exe tpm-helper <dir>` as an administrator, which Windows asks the user about.
    pub fn run_elevated(dir: &std::path::Path) -> Result<Helper, String> {
        use windows::Win32::Foundation::ERROR_CANCELLED;
        use windows::Win32::UI::Shell::{SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW, ShellExecuteExW};
        use windows::Win32::UI::WindowsAndMessaging::SW_HIDE;
        let exe = HSTRING::from(std::env::current_exe().map_err(|e| e.to_string())?.as_os_str());
        let params = HSTRING::from(format!("tpm-helper \"{}\"", dir.display()));
        let mut info = SHELLEXECUTEINFOW {
            cbSize: size_of::<SHELLEXECUTEINFOW>() as u32,
            fMask: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC,
            lpVerb: w!("runas"),
            lpFile: PCWSTR(exe.as_ptr()),
            lpParameters: PCWSTR(params.as_ptr()),
            nShow: SW_HIDE.0,
            ..Default::default()
        };
        unsafe { ShellExecuteExW(&mut info) }.map_err(|e| {
            if e.code() == ERROR_CANCELLED.to_hresult() {
                "Windows asked for permission and it wasn't given, so the TPM check didn't run.".to_string()
            } else {
                format!("Scout couldn't start the TPM check: {}", e.message())
            }
        })?;
        if info.hProcess.is_invalid() {
            return Err("Scout couldn't start the TPM check.".into());
        }
        Ok(Helper(info.hProcess))
    }

    const KEY_PREFIX: &str = "Scout account check ";

    /// Deletes attestation keys a verification that didn't finish (Scout closed halfway) left in the TPM's key store.
    fn delete_leftovers(p: &Provider) {
        let mut names = vec![];
        let mut state: *mut core::ffi::c_void = std::ptr::null_mut();
        loop {
            let mut item: *mut NCryptKeyName = std::ptr::null_mut();
            if unsafe { NCryptEnumKeys(p.0, PCWSTR::null(), &mut item, &mut state, NCRYPT_SILENT_FLAG) }.is_err() || item.is_null() {
                break;
            }
            let name = unsafe { (*item).pszName.to_string() }.unwrap_or_default();
            let _ = unsafe { NCryptFreeBuffer(item as _) };
            if name.starts_with(KEY_PREFIX) {
                names.push(name);
            }
        }
        if !state.is_null() {
            let _ = unsafe { NCryptFreeBuffer(state) };
        }
        for name in names {
            let mut key = NCRYPT_KEY_HANDLE::default();
            if unsafe { NCryptOpenKey(p.0, &mut key, &HSTRING::from(name), CERT_KEY_SPEC(0), NCRYPT_SILENT_FLAG) }.is_ok() {
                let _ = unsafe { NCryptDeleteKey(key, 0) };
            }
        }
    }

    impl Attestation {
        pub fn begin() -> Result<(Attestation, Request), String> {
            let p = provider()?;
            delete_leftovers(&p);
            let (ek_modulus, ek_exponent) = ek_from(&p)?;
            let mut ek_certs = vec![];
            for name in [NCRYPT_PCP_RSA_EKNVCERT_PROPERTY, NCRYPT_PCP_RSA_EKCERT_PROPERTY, NCRYPT_PCP_EKNVCERT_PROPERTY, NCRYPT_PCP_EKCERT_PROPERTY, NCRYPT_PCP_INTERMEDIATE_CA_EKCERT_PROPERTY] {
                certs(&p, name, &mut ek_certs);
            }
            let mut id = [0u8; 8];
            getrandom::fill(&mut id).map_err(|e| e.to_string())?;
            let name = HSTRING::from(format!("{KEY_PREFIX}{}", super::hex(&id)));
            let mut key = NCRYPT_KEY_HANDLE::default();
            unsafe { NCryptCreatePersistedKey(p.0, &mut key, BCRYPT_RSA_ALGORITHM, &name, CERT_KEY_SPEC(0), NCRYPT_OVERWRITE_KEY_FLAG) }
                .map_err(|e| err("making an attestation key", e))?;
            let att = Attestation { key, _provider: p };
            unsafe { NCryptSetProperty(key.into(), NCRYPT_PCP_KEY_USAGE_POLICY_PROPERTY, &NCRYPT_PCP_IDENTITY_KEY.to_le_bytes(), NCRYPT_FLAGS(0)) }
                .map_err(|e| err("making an attestation key", e))?;
            unsafe { NCryptFinalizeKey(key, NCRYPT_FLAGS(0)) }.map_err(|e| err("making an attestation key", e))?;
            // TPM2B_PUBLIC, TPM2B_CREATION_DATA, TPM2B_ATTEST, TPMT_SIGNATURE: only the first is needed.
            let binding = property(key.into(), NCRYPT_PCP_TPM12_IDBINDING_PROPERTY).map_err(|e| err("reading the attestation key", e))?;
            let len = binding.get(..2).map(|b| u16::from_be_bytes([b[0], b[1]]) as usize).unwrap_or(0);
            let ak_public = binding.get(2..2 + len).filter(|_| len > 0).ok_or(format!("{NO_TPM} (it isn't a TPM 2.0)"))?.to_vec();
            Ok((att, Request { ek_modulus, ek_exponent, ek_certs, ak_public }))
        }

        /// Has the TPM open what the server sent (TPM2B_ID_OBJECT then TPM2B_ENCRYPTED_SECRET) and returns the secret.
        pub fn activate(&self, blob: &[u8]) -> Result<Vec<u8>, String> {
            unsafe { NCryptSetProperty(self.key.into(), NCRYPT_PCP_TPM12_IDACTIVATION_PROPERTY, blob, NCRYPT_FLAGS(0)) }
                .map_err(|e| err("answering the server's challenge", e))?;
            property(self.key.into(), w!("PCP_TPM12_IDACTIVATION")).map_err(|e| err("answering the server's challenge", e))
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use super::Request;

    const ONLY: &str = "Verifying with a TPM only works on Windows.";

    pub fn ek_public() -> Result<(Vec<u8>, Vec<u8>), String> {
        Err(ONLY.into())
    }

    pub struct Helper;

    impl Helper {
        pub fn running(&self) -> bool {
            false
        }
    }

    pub fn run_elevated(_dir: &std::path::Path) -> Result<Helper, String> {
        Err(ONLY.into())
    }

    pub struct Attestation;

    impl Attestation {
        pub fn begin() -> Result<(Attestation, Request), String> {
            Err(ONLY.into())
        }

        pub fn activate(&self, _blob: &[u8]) -> Result<Vec<u8>, String> {
            Err(ONLY.into())
        }
    }
}
