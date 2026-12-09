/*
 * TLS session reuse on FTPS data connections. Servers that require it (proftpd, vsftpd and FileZilla
 * Server by default) refuse a data connection whose TLS handshake does not resume the control
 * connection's session. basic-ftp offers `controlSocket.getSession()` to each data connection: under Node
 * (OpenSSL) that session is resumable in TLS 1.3 too, under Electron (BoringSSL) it is not. There only the
 * tickets delivered by the socket's 'session' event can be resumed, so the control socket offers those.
 */
import { NavetteError } from '../../errors.js';

/** What offerLatestTlsSession needs from a socket: a tls.TLSSocket (a fake one in tests). */
export interface TlsTicketSocket {
  on(event: 'session', listener: (session: Buffer) => void): unknown;
  getSession(): Buffer | undefined;
}

/**
 * Make `socket.getSession()` return the latest session ticket the server sent on this socket, so that
 * every data connection offers it. Before the first ticket, the socket's own getSession() is the fallback.
 * That also covers a ticket sent before the listener existed: Node delivers tickets only to a socket that
 * already has a 'session' listener, and drops the others. So call this as soon as the socket is created,
 * before its handshake completes. No TLS version cap. Returns a getter for the latest ticket (undefined
 * before the first one).
 */
export function offerLatestTlsSession(socket: TlsTicketSocket): () => Buffer | undefined {
  let latest: Buffer | undefined;
  const own = socket.getSession.bind(socket);
  socket.on('session', (session: Buffer) => {
    latest = session;
  });
  socket.getSession = () => latest ?? own();
  return () => latest;
}

/** Replies that refuse a data connection: proftpd 425, vsftpd 522. */
const REFUSED_DATA_CONNECTION = new Set([425, 522]);

/**
 * FTP_TLS_SESSION_REUSE (details `{ reply }`) when a transfer was refused with 425 or 522 after a data
 * connection whose TLS handshake did not resume the control session (`dataResumed === false`). Otherwise
 * undefined: no TLS data connection, or a resumed one, so the refusal has another cause.
 */
export function sessionReuseRefusal(endpoint: string, replyCode: number, reply: string, dataResumed: boolean | undefined): NavetteError | undefined {
  if (!REFUSED_DATA_CONNECTION.has(replyCode) || dataResumed !== false) return undefined;
  return new NavetteError('FTP_TLS_SESSION_REUSE', `${endpoint}: the server requires TLS session reuse on data connections, which this connection could not provide`, {
    details: { reply },
  });
}
