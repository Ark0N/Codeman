/** Owner-private explicit notes delivery through the ordinary session input primitives. */
import { SessionNotesInputBusyError, type NotesDelivery } from '../session-notes-delivery.js';
import { isMultiUserMode } from '../config/multiuser.js';
import type { Session } from '../session.js';
import type { TerminalMultiplexer } from '../mux-interface.js';
import type { RemoteWakeRegistry } from '../remote-wake.js';
export type { NotesDelivery } from '../session-notes-delivery.js';
export function notesDestination(session: Session, owner?: string): boolean {
  return (
    ((!isMultiUserMode() && owner === undefined) || (owner !== undefined && session.owner === owner)) &&
    session.pid != null &&
    ['idle', 'busy'].includes(session.status)
  );
}
export async function deliverNotesInput(
  sessions: ReadonlyMap<string, Session>,
  mux: Pick<TerminalMultiplexer, 'isPaneDead'>,
  wake: Pick<RemoteWakeRegistry, 'checkReachable'> | null,
  id: string,
  owner: string | undefined,
  text: string,
  /** The caller's own condition, checked with ours up to the moment of the paste and of its Enter. */
  canWrite: () => boolean = () => true
): Promise<NotesDelivery> {
  const session = sessions.get(id);
  const eligible = () => !!session && sessions.get(id) === session && notesDestination(session, owner) && canWrite();
  if (!eligible()) return { delivery: 'failed', message: 'Destination is no longer active or owned by you.' };
  try {
    if (session!.remote && wake && (await wake.checkReachable(session!)) === false)
      return { delivery: 'failed', message: 'Destination host is unavailable. Nothing was sent.' };
    if (session!.usesMux !== false && session!.muxName && (await mux.isPaneDead(session!.muxName)))
      return { delivery: 'failed', message: 'Destination worker has exited. Nothing was sent.' };
  } catch {
    return { delivery: 'failed', message: 'Could not verify destination. Nothing was sent.' };
  }
  // Probes yield: ownership and the exact live object must still agree at the write boundary.
  if (!eligible()) return { delivery: 'failed', message: 'Destination changed. Nothing was sent.' };
  try {
    const submitted = await session!.writeNotesInput(text, eligible);
    return submitted
      ? { delivery: 'submitted' }
      : {
          delivery: 'unknown',
          message: 'Delivery was not acknowledged. Inspect the destination before sending again.',
        };
  } catch (error) {
    if (error instanceof SessionNotesInputBusyError) return { delivery: 'failed', message: error.message };
    return {
      delivery: 'unknown',
      message: 'Delivery was not acknowledged. Inspect the destination before sending again.',
    };
  }
}
