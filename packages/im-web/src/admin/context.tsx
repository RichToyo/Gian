import { createContext, useContext } from 'react';
import type { SessionResponse } from '../api/contract';
import type { Resource } from './ui';
import type { ConfirmRequest } from './ui';
import type {
  AdminBot, AdminConversation, AdminDevice, ApnsConfig, BackupsResponse, Invite, ServerStatus, Settings, StorageResponse,
} from './types';

type Loaded<T> = { res: Resource<T>; reload: () => Promise<void>; set: (update: (data: T) => T) => void };

export interface ConsoleValue {
  session: SessionResponse;
  ownerId: string;
  section: string;
  /** Row id to highlight after a jump from Needs attention or the palette. */
  highlight: string | null;
  status: Loaded<ServerStatus> & { checkedAt: number | null };
  devices: Loaded<AdminDevice[]>;
  bots: Loaded<AdminBot[]>;
  conversations: Loaded<AdminConversation[]>;
  storage: Loaded<StorageResponse>;
  backups: Loaded<BackupsResponse>;
  apns: Loaded<ApnsConfig>;
  settings: Loaded<Settings>;
  invites: Loaded<Invite[]>;
  go: (to: string) => void;
  notify: (message: string) => void;
  confirm: (request: ConfirmRequest) => void;
  openPalette: () => void;
  theme: 'light' | 'dark';
  setTheme: (theme: 'system' | 'light' | 'dark') => void;
  themeChoice: 'system' | 'light' | 'dark';
  actions: {
    newInvite: () => void;
    unenroll: (device: AdminDevice) => void;
    offboard: (bot: AdminBot) => void;
    backupNow: () => Promise<void>;
    testPush: () => Promise<void>;
    editApns: () => void;
    deleteConversation: (conversation: AdminConversation) => void;
    changePassword: () => void;
    regenerateRecovery: () => void;
    signOutAll: () => void;
    signOut: () => void;
    refreshAll: () => void;
  };
}

export const ConsoleContext = createContext<ConsoleValue | null>(null);
export function useConsole() {
  const value = useContext(ConsoleContext);
  if (!value) throw new Error('ConsoleContext is required');
  return value;
}
