import { createContext, useContext, useRef, useState, type ReactNode } from 'react';
import { useAuth } from '../../auth';
import { clipboardAfterPaste, newRequestId, pasteFingerprint, type Clipboard } from './clipboard';
import { movedFromResult } from './selection';
import type { BatchResult } from './api';

type PasteTicket = { key: string; id: string; aclVersion?: number; nameMap?: Record<string, string> };
/**
 * 剪切成功后的"源身份已离开原位"广播。
 *
 * 用会话级通知而不是各页面自己清：源工作区可能挂在另一个标签上仍处于挂载状态，
 * 只清粘贴目标页面的局部选择会留下一批幽灵项。
 */
type CutPrune = { revision: number; folderIds: number[]; refIds: number[] };
type Session = {
  clipboard: Clipboard | null;
  setClipboard: (clipboard: Clipboard | null) => void;
  revision: number;
  notifyChanged: () => void;
  pasting: boolean;
  cutPrune: CutPrune;
  beginPaste: (clipboard: Clipboard, target: number, aclVersion?: number, nameMap?: Record<string, string>) => PasteTicket | null;
  finishPaste: (clipboard: Clipboard, result?: BatchResult) => void;
  resetTicket: () => void;
};
const Context = createContext<Session | null>(null);

/** AuthGate unmounts on logout; key also resets state on an account switch. No browser storage. */
export function WorkspaceSessionProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  return <SessionState key={user?.id ?? 'anonymous'}>{children}</SessionState>;
}

function SessionState({ children }: { children: ReactNode }) {
  const [clipboard, updateClipboard] = useState<Clipboard | null>(null);
  const [revision, setRevision] = useState(0);
  const [pasting, setPasting] = useState(false);
  const [cutPrune, setCutPrune] = useState<CutPrune>({ revision: 0, folderIds: [], refIds: [] });
  const ticket = useRef<PasteTicket | null>(null);
  const inFlight = useRef(false);
  const notifyChanged = () => setRevision((value) => value + 1);
  return <Context.Provider value={{
    clipboard, revision, pasting, notifyChanged, cutPrune,
    setClipboard: (next) => { ticket.current = null; updateClipboard(next); },
    resetTicket: () => { ticket.current = null; },
    beginPaste: (clip, target, aclVersion, nameMap) => {
      if (inFlight.current) return null;
      const key = pasteFingerprint({ mode: clip.mode, targetFolderId: target, items: clip.items, nameMap });
      if (!ticket.current || ticket.current.key !== key) ticket.current = { key, id: newRequestId(), aclVersion, nameMap };
      inFlight.current = true;
      setPasting(true);
      return ticket.current;
    },
    finishPaste: (clip, result) => {
      inFlight.current = false;
      setPasting(false);
      if (!result) return; // Keep exactly the same request on a network retry.
      ticket.current = null;
      updateClipboard((current) => current === clip ? clipboardAfterPaste(clip, result) : current);
       
      if (result.action === 'cut') {
        const moved = movedFromResult(result);
        if (moved.folderIds.length || moved.refIds.length) {
          setCutPrune((previous) => ({ revision: previous.revision + 1, folderIds: moved.folderIds, refIds: moved.refIds }));
        }
      }
      notifyChanged();
    },
  }}>{children}</Context.Provider>;
}

export function useWorkspaceSession() {
  const session = useContext(Context);
  if (!session) throw new Error('WorkspaceSessionProvider is required');
  return session;
}
