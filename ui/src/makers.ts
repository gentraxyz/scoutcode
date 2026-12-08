// Who made a model, read from its id and name, and the logo that stands for them. The model menu draws these beside
// models, and a Home model's icon is one of them: admins pick it on the website's Home models card
// (src/components/AdminHome.tsx imports this file), or it's suggested from the model's name and ids.
const svgs = import.meta.glob(['../../assets/makers/*.svg', '../../assets/providers/*.svg'], { eager: true, query: '?url', import: 'default' }) as Record<string, string>;
const svg = (path: string) => svgs[`../../assets/${path}.svg`] ?? '';
export const makerLogo = (name: string) => svg(`makers/${name}`);

export type Maker = { id: string; name: string; logo: string };
const maker = (id: string, name: string, path: string): Maker => ({ id, name, logo: svg(path) });
const META = maker('meta', 'Meta', 'makers/meta');

/** Checked in order: fine-tunes name their base model last. */
const FOUND: [RegExp, Maker][] = [
  [/hermes|nous/, maker('nous', 'Nous Research', 'providers/hermes')],
  [/deepseek/, maker('deepseek', 'DeepSeek', 'makers/deepseek')],
  [/kimi|moonshot/, maker('moonshot', 'Moonshot AI', 'makers/moonshot')],
  [/qwen|qwq/, maker('qwen', 'Qwen', 'makers/qwen')],
  [/glm|zhipu|z-ai|z\.ai|zai|cogview/, maker('zai', 'Z.ai', 'makers/zai')],
  [/minimax/, maker('minimax', 'MiniMax', 'makers/minimax')],
  [/stepfun|(^|[\s/:])step-?\d/, maker('stepfun', 'StepFun', 'makers/stepfun')],
  [/inclusion|(^|[\s/:])(ling|ring|ming)-/, maker('inclusionai', 'inclusionAI', 'makers/inclusionai')],
  [/upstage|solar-?(pro|mini|open)/, maker('upstage', 'Upstage', 'makers/upstage')],
  [/baidu|ernie|wenxin|qianfan/, maker('baidu', 'Baidu', 'makers/baidu')],
  [/agnes/, maker('agnes', 'Agnes AI', 'makers/agnes')],
  [/xiaomi|mimo/, maker('xiaomi', 'Xiaomi', 'makers/xiaomi')],
  [/\bmuse\b|muse-?spark/, META],
  [/mistral|codestral|devstral|magistral|pixtral/, maker('mistral', 'Mistral', 'providers/vibe')],
  [/cohere|command-?[ar]\b/, maker('cohere', 'Cohere', 'providers/cohere')],
  [/nemotron|nvidia/, maker('nvidia', 'NVIDIA', 'providers/nvidia')],
  [/claude|anthropic|opus|sonnet|haiku/, maker('anthropic', 'Anthropic', 'providers/claude')],
  [/gemini|gemma|google/, maker('google', 'Google', 'providers/gemini')],
  [/grok|x-ai|xai\//, maker('xai', 'xAI', 'providers/grok')],
  [/gpt|openai|chatgpt|codex|(^|[\s/])o[134](-|\s|$)/, maker('openai', 'OpenAI', 'providers/codex')],
  [/llama|meta-/, META],
  [/(^|[\s/-])phi-?\d|microsoft/, maker('microsoft', 'Microsoft', 'makers/microsoft')],
  [/amazon|(^|[\s/:.-])(nova|titan)-/, maker('amazon', 'Amazon', 'makers/amazon')],
];

/** Every maker once, for picking an icon by hand. */
export const MAKERS: Maker[] = FOUND.map(([, m]) => m).filter((m, i, all) => all.indexOf(m) === i);
export const makerById = (id: string) => MAKERS.find((m) => m.id === id);

/** Who made the model a piece of text (an id, a name) is about, if it says. */
export function makerOf(text: string): Maker | undefined {
  const n = text.toLowerCase().replace(/(^|\s)hermes\//g, '$1');
  return FOUND.find(([re]) => re.test(n))?.[1];
}

/** The icons to suggest for a model from its name and the ids its providers know it by, the most named first: Opus, Sonnet and Haiku all suggest Anthropic's. */
export function suggestIcons(texts: string[]): Maker[] {
  const count = new Map<Maker, number>();
  for (const s of texts) {
    const m = makerOf(s);
    if (m) count.set(m, (count.get(m) ?? 0) + 1);
  }
  return [...count].sort((a, b) => b[1] - a[1]).map(([m]) => m);
}

/** What a Home model's `icon` is when admins took the suggested one off. */
export const NO_ICON = 'none';

/** A Home model's icon: the one admins picked, none when they took it off, else the first one suggested. */
export function homeIcon(icon: string | null | undefined, texts: string[]): Maker | null {
  if (icon === NO_ICON) return null;
  return (icon && makerById(icon)) || suggestIcons(texts)[0] || null;
}
