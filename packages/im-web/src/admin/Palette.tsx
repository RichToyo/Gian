import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useConsole } from './context';
import { hostState, isZombie, plural } from './model';
import { Icon, useFocusTrap } from './ui';

type Group = 'Commands' | 'Sections' | 'Hosts' | 'Bots';
interface Item { id: string; group: Group; icon: string; label: string; hint?: string; keywords?: string; danger?: boolean; run: () => void }
const GROUPS: Group[] = ['Commands', 'Sections', 'Hosts', 'Bots'];
const PER_GROUP = 8;

function highlight(label: string, query: string): ReactNode {
  if (!query) return label;
  const at = label.toLowerCase().indexOf(query);
  if (at < 0) return label;
  return <>{label.slice(0, at)}<mark>{label.slice(at, at + query.length)}</mark>{label.slice(at + query.length)}</>;
}

export function Palette({ onClose }: { onClose: () => void }) {
  const ctx = useConsole();
  const { actions, go, devices, bots } = ctx;
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  const listId = useId();
  useFocusTrap(ref, onClose);

  const items = useMemo<Item[]>(() => {
    const deviceList = (devices.res.data ?? []).filter(device => !device.revoked_at);
    const botList = (bots.res.data ?? []).filter(bot => bot.member.status !== 'offboarded');
    const stale = deviceList.find(device => hostState(device) === 'stale');
    const zombie = botList.find(bot => isZombie(bot, devices.res.data));
    const commands: Item[] = [
      { id: 'c:invite', group: 'Commands', icon: 'ticket', label: 'New enrollment code', keywords: 'invite enroll add host mac iphone', run: actions.newInvite },
      { id: 'c:unenroll', group: 'Commands', icon: 'unplug', label: 'Unenroll Host…', hint: stale ? `${stale.label} suggested` : undefined, keywords: 'remove revoke kick device', danger: true, run: () => stale ? actions.unenroll(stale) : go('/admin/hosts') },
      { id: 'c:offboard', group: 'Commands', icon: 'user-minus', label: 'Offboard bot…', hint: zombie ? `${zombie.member.display_name} suggested` : undefined, keywords: 'zombie retire remove cleanup', danger: true, run: () => zombie ? actions.offboard(zombie) : go('/admin/bots') },
      { id: 'c:backup', group: 'Commands', icon: 'database', label: 'Back up database now', keywords: 'backup mysql dump', run: () => void actions.backupNow() },
      { id: 'c:push', group: 'Commands', icon: 'send', label: 'Send test push', keywords: 'apns notification ios', run: () => void actions.testPush() },
      { id: 'c:apns', group: 'Commands', icon: 'bell-ring', label: 'Configure push (APNs)…', keywords: 'apns p8 key team topic', run: actions.editApns },
      { id: 'c:storage', group: 'Commands', icon: 'hard-drive', label: 'Clean up storage…', keywords: 'attachments disk reclaim files', run: () => go('/admin/channels#storage') },
      { id: 'c:password', group: 'Commands', icon: 'key-round', label: 'Change password…', keywords: 'security account', run: actions.changePassword },
      { id: 'c:signout-all', group: 'Commands', icon: 'log-out', label: 'Sign out all sessions…', keywords: 'revoke sessions security', danger: true, run: actions.signOutAll },
      { id: 'c:theme', group: 'Commands', icon: ctx.theme === 'dark' ? 'sun' : 'moon', label: ctx.theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme', keywords: 'appearance theme dark light mode', run: () => ctx.setTheme(ctx.theme === 'dark' ? 'light' : 'dark') },
      { id: 'c:refresh', group: 'Commands', icon: 'refresh-cw', label: 'Refresh all data', keywords: 'reload', run: actions.refreshAll },
      { id: 'c:signout', group: 'Commands', icon: 'log-out', label: 'Sign out', keywords: 'logout', run: actions.signOut },
    ];
    const sections: Item[] = [
      { id: 's:overview', group: 'Sections', icon: 'layout-dashboard', label: 'Overview & Health', keywords: 'home status logs apns needs attention', run: () => go('/admin/overview') },
      { id: 's:hosts', group: 'Sections', icon: 'laptop', label: 'Hosts & Enrollment', keywords: 'devices invites codes', run: () => go('/admin/hosts') },
      { id: 's:bots', group: 'Sections', icon: 'bot', label: 'Bot Employees', keywords: 'bots remote dm', run: () => go('/admin/bots') },
      { id: 's:channels', group: 'Sections', icon: 'hash', label: 'Channels, DMs & Storage', keywords: 'conversations backups attachments', run: () => go('/admin/channels') },
      { id: 's:account', group: 'Sections', icon: 'shield', label: 'Account & Security', keywords: 'password totp sessions limits', run: () => go('/admin/account') },
      { id: 's:audit', group: 'Sections', icon: 'history', label: 'Audit log', keywords: 'security events', run: () => go('/admin/account#audit') },
    ];
    const hosts: Item[] = deviceList.map(device => {
      const state = hostState(device);
      return { id: `h:${device.id}`, group: 'Hosts', icon: device.platform === 'ios' ? 'smartphone' : 'laptop', label: device.label,
        hint: `${state === 'unknown' ? 'status unknown' : state} · ${plural(device.bot_count ?? 0, 'bot')}`, keywords: device.platform, run: () => go(`/admin/hosts#${device.id}`) };
    });
    const botItems: Item[] = botList.map(bot => ({
      id: `b:${bot.member.id}`, group: 'Bots', icon: isZombie(bot, devices.res.data) ? 'ghost' : 'bot', label: bot.member.display_name,
      hint: `@${bot.member.handle}${bot.host_label ? ` · ${bot.host_label}` : ''}${isZombie(bot, devices.res.data) ? ' · zombie' : bot.presence === 'online' ? ' · online' : ''}`,
      keywords: `${bot.member.handle} ${bot.host_label ?? ''}`, run: () => go(`/admin/bots#${bot.member.id}`),
    }));
    return [...commands, ...sections, ...hosts, ...botItems];
  }, [actions, go, devices.res.data, bots.res.data, ctx]);

  const q = query.trim().toLowerCase();
  const results = useMemo(() => {
    const matched = q ? items.filter(item => item.label.toLowerCase().includes(q) || item.keywords?.toLowerCase().includes(q) || item.hint?.toLowerCase().includes(q)) : items.filter(item => item.group !== 'Bots');
    // Best match first: label prefix, then label substring, then keyword/hint only.
    const score = (item: Item) => !q ? 0 : item.label.toLowerCase().startsWith(q) ? 0 : item.label.toLowerCase().includes(q) ? 1 : 2;
    const ranked = matched.map((item, order) => ({ item, order })).sort((a, b) => score(a.item) - score(b.item) || a.order - b.order).map(entry => entry.item);
    const groups = q ? [...new Set(ranked.map(item => item.group))] : GROUPS;
    return groups.flatMap(group => ranked.filter(item => item.group === group).slice(0, q ? PER_GROUP : group === 'Hosts' ? 5 : PER_GROUP * 2));
  }, [items, q]);
  const groupOrder = [...new Set(results.map(item => item.group))];
  const index = Math.min(active, Math.max(0, results.length - 1));
  const run = (item: Item | undefined) => { if (!item) return; onClose(); item.run(); };
  const move = (delta: number) => setActive(current => results.length ? (Math.min(current, results.length - 1) + delta + results.length) % results.length : 0);
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') { event.preventDefault(); move(1); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); move(-1); }
    else if (event.key === 'Home' && results.length) { event.preventDefault(); setActive(0); }
    else if (event.key === 'End' && results.length) { event.preventDefault(); setActive(results.length - 1); }
    else if (event.key === 'Enter') { event.preventDefault(); run(results[index]); }
  };
  const optionId = (item: Item) => `${listId}-${item.id.replace(/[^\w-]/g, '_')}`;
  const activeId = results[index] ? optionId(results[index]!) : undefined;
  // Keep the keyboard-selected option visible when arrowing through a long list.
  useEffect(() => { if (activeId) document.getElementById(activeId)?.scrollIntoView?.({ block: 'nearest' }); }, [activeId]);

  return <div className="scrim top" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="palette" role="dialog" aria-modal="true" aria-label="Command palette" ref={ref}>
      <div className="pin"><Icon name="search" />
        <input data-autofocus value={query} onChange={event => { setQuery(event.target.value); setActive(0); }} onKeyDown={onKeyDown}
          placeholder="Search commands, Hosts, bots and sections" aria-label="Search commands, Hosts, bots and sections" role="combobox" aria-expanded="true"
          aria-controls={listId} aria-autocomplete="list" aria-activedescendant={activeId} autoComplete="off" spellCheck={false} />
        <span className="kbd">Esc</span></div>
      <div className="res" id={listId} role="listbox" aria-label="Results">
        {results.length === 0 && <div className="none">No matches for “{query.trim()}”</div>}
        {groupOrder.map(group => {
          const inGroup = results.filter(item => item.group === group);
          if (!inGroup.length) return null;
          return <div role="group" aria-labelledby={`${listId}-${group}`} key={group}>
            <div className="grp" id={`${listId}-${group}`} role="presentation">{group}</div>
            {inGroup.map(item => {
              const at = results.indexOf(item);
              return <div key={item.id} id={optionId(item)} role="option" aria-selected={at === index} className={`it${at === index ? ' on' : ''}${item.danger ? ' danger' : ''}`}
                onMouseMove={() => { if (at !== index) setActive(at); }} onMouseDown={event => event.preventDefault()} onClick={() => run(item)}>
                <Icon name={item.icon} /><b>{highlight(item.label, q)}</b>{item.hint && <span className="muted">{item.hint}</span>}
                {at === index && <span className="r"><span className="kbd">↵</span></span>}</div>;
            })}
          </div>;
        })}
      </div>
      <div className="ft"><span><span className="kbd">↑↓</span> move</span><span><span className="kbd">↵</span> run</span><span>Destructive commands always ask to confirm</span><span><span className="kbd">Esc</span> close</span></div>
    </div>
  </div>;
}
