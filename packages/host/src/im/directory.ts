import type { ChannelMemberDirectory, ChannelMemberInfo, ChannelMemberKind } from '@gian/shared';

/**
 * Pluggable member source registered into the IM directory (e.g., local bots,
 * remote bots). Keeps the IM layer completely free of direct bot/remote table SQL.
 */
export interface MemberDirectorySource {
  readonly kind: ChannelMemberKind;
  exists(actorId: string): boolean;
  resolve(actorIds: readonly string[]): ChannelMemberInfo[];
  listAssignableBots(): ChannelMemberInfo[];
}

export class CompositeMemberDirectory implements ChannelMemberDirectory {
  private readonly sources = new Map<ChannelMemberKind, MemberDirectorySource>();

  registerSource(source: MemberDirectorySource): () => void {
    this.sources.set(source.kind, source);
    return () => {
      if (this.sources.get(source.kind) === source) {
        this.sources.delete(source.kind);
      }
    };
  }

  exists(actorId: string): boolean {
    for (const source of this.sources.values()) {
      if (source.exists(actorId)) return true;
    }
    return false;
  }

  resolve(actorIds: readonly string[]): ChannelMemberInfo[] {
    if (!actorIds.length) return [];
    const byId = new Map<string, ChannelMemberInfo>();
    const remaining = new Set(actorIds);
    for (const source of this.sources.values()) {
      if (!remaining.size) break;
      const found = source.resolve([...remaining]);
      for (const info of found) {
        if (!byId.has(info.id)) {
          byId.set(info.id, info);
          remaining.delete(info.id);
        }
      }
    }
    const ordered: ChannelMemberInfo[] = [];
    for (const id of actorIds) {
      const info = byId.get(id);
      if (info) ordered.push(info);
    }
    return ordered;
  }

  listAssignableBots(): ChannelMemberInfo[] {
    const seen = new Set<string>();
    const list: ChannelMemberInfo[] = [];
    for (const source of this.sources.values()) {
      for (const bot of source.listAssignableBots()) {
        if (bot.kind === 'human' || seen.has(bot.id)) continue;
        seen.add(bot.id);
        list.push(bot);
      }
    }
    return list;
  }
}
