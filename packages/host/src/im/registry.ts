import type {
  ChannelMemberAdapter,
  ChannelMemberKind,
  ChannelOutputSink,
} from '@gian/shared';
import { CompositeMemberDirectory, type MemberDirectorySource } from './directory.js';

/**
 * Central registration hooks for member adapters and channel output sinks.
 * Track 3 (Remote) plugs in `RemoteBotMemberAdapter` and `ExternalChannelSink`
 * through these hooks without modifying the bot runtime or `pa/groups/`.
 */
export class ImRegistry {
  readonly directory = new CompositeMemberDirectory();
  private readonly adapters = new Map<ChannelMemberKind, ChannelMemberAdapter>();
  private readonly sinks = new Map<string, ChannelOutputSink>();
  private readonly sinkListeners = new Set<(key: string, sink: ChannelOutputSink | null) => void>();

  registerMemberAdapter(
    adapter: ChannelMemberAdapter,
    directorySource?: MemberDirectorySource,
  ): () => void {
    this.adapters.set(adapter.kind, adapter);
    const unregisterSource = directorySource ? this.directory.registerSource(directorySource) : undefined;
    return () => {
      if (this.adapters.get(adapter.kind) === adapter) {
        this.adapters.delete(adapter.kind);
      }
      unregisterSource?.();
    };
  }

  getAdapter(kind: ChannelMemberKind): ChannelMemberAdapter | undefined {
    return this.adapters.get(kind);
  }

  registerChannelOutputSink(key: string, sink: ChannelOutputSink): () => void {
    this.sinks.set(key, sink);
    for (const listener of this.sinkListeners) listener(key, sink);
    return () => {
      if (this.sinks.get(key) === sink) {
        this.sinks.delete(key);
        for (const listener of this.sinkListeners) listener(key, null);
      }
    };
  }

  getChannelOutputSink(key: string): ChannelOutputSink | undefined {
    return this.sinks.get(key);
  }

  onSinkChange(listener: (key: string, sink: ChannelOutputSink | null) => void): () => void {
    this.sinkListeners.add(listener);
    return () => {
      this.sinkListeners.delete(listener);
    };
  }
}
