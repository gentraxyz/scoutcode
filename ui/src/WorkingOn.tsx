// "Working on …" under the prompt box: the picker that switches between this PC's projects.
import { useEffect, useRef, useState } from 'react';
import { act, projectDir, type View } from './api';
import { focusComposer, ui, useCore, useView } from './store';
import { Icon, IconButton, MenuItem, Popover } from './widgets';
import { useTranslation } from './i18n';

const norm = (p: string) => p.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();

/** A project in the picker, with a ⋯ menu to rename it or take it off the list (its folder and chats stay). */
function ProjectRow({ p, open, close }: { p: View['projects'][number]; open: boolean; close: () => void }) {
  const { t } = useTranslation();
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(p.name);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { if (renaming) input.current?.select(); }, [renaming]);
  const commit = () => {
    setRenaming(false);
    const next = name.trim();
    if (next && next !== p.name) act('renameProject', { path: p.path, name: next });
  };
  if (renaming) {
    return (
      <input ref={input} className="working-rename" value={name} maxLength={80} spellCheck={false} onChange={(e) => setName(e.target.value)} onBlur={commit}
        onKeyDown={(e) => { if (e.key === 'Enter') commit(); if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setName(p.name); setRenaming(false); } }} />
    );
  }
  return (
    <div className="working-row" title={p.path}>
      <MenuItem icon="folder" selected={open} onClick={() => {
        close();
        if (!open) act('changeProject', { dir: p.path });
        focusComposer();
      }}>{p.name}</MenuItem>
      <Popover width={160} align="end" trigger={(on, toggle) => <IconButton icon="more" tip={t('Sidebar.more')} size={24} active={on} className="working-more" onClick={toggle} />}>
        {(closeMenu) => (
          <>
            <MenuItem icon="pencil" onClick={() => { closeMenu(); setName(p.name); setRenaming(true); }}>{t('CodeAgents.rename')}</MenuItem>
            {/* The open project stays, so the chat on screen always has one. */}
            <MenuItem icon="trash" disabled={open} onClick={() => { closeMenu(); act('removeProject', { path: p.path }); }}>{t('Sidebar.delete')}</MenuItem>
          </>
        )}
      </Popover>
    </div>
  );
}

/** Where the next chat runs: one of this PC's project folders, and whether it gets its own worktree. */
export function WorkingOn({ disabled }: { disabled?: boolean }) {
  const { t } = useTranslation();
  const projects = useView('projects');
  const chat = useView('chat');
  // A new chat in a git repository can go in its own worktree; once it has started in one, the chip says so.
  const started = useCore((s) => s.items.length > 0);
  const worktreeChip = chat.inWorktree || (chat.git && !started);
  return (
    <span className="working-on">
      <Popover width={260} side="top" trigger={(open, toggle) => (
        <button type="button" className={`chip working-chip ${open ? 'open' : ''}`} disabled={disabled} title={t('WorkingOn.switch_tip', { path: chat.cwd })} onClick={toggle}>
          <Icon name={chat.temp ? 'clock' : 'folderOpen'} size={14} />
          <span className="ellipsis">{chat.project}</span>
        </button>
      )}>
        {(close) => (
          <div className="working-menu">
            {projects.map((p) => <ProjectRow key={p.path} p={p} open={norm(p.path) === norm(projectDir(chat.cwd))} close={close} />)}
            <hr />
            <MenuItem icon="folderPlus" onClick={() => { close(); ui.set({ pickingFolder: true }); }}>{t('WorkingOn.new_project')}</MenuItem>
            <MenuItem icon="clock" selected={!!chat.temp} onClick={() => { close(); ui.set({ pickingFolder: 'temp' }); }}>{t('WorkingOn.temp_project')}</MenuItem>
          </div>
        )}
      </Popover>
      {worktreeChip && (
        <button
          type="button"
          className={`chip working-chip worktree-chip ${chat.worktree || chat.inWorktree ? 'on' : ''}`}
          disabled={disabled || chat.inWorktree}
          aria-pressed={!!(chat.worktree || chat.inWorktree)}
          title={chat.inWorktree ? t('WorkingOn.in_worktree', { cwd: chat.cwd }) : chat.worktree ? t('WorkingOn.worktree_on') : t('WorkingOn.worktree_off')}
          onClick={() => act('setWorktree', { on: !chat.worktree })}
        >
          <Icon name="layers" size={14} />
          <span>{t('WorkingOn.worktree')}</span>
        </button>
      )}
    </span>
  );
}

