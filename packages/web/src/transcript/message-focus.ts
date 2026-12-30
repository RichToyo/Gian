/** Where a message lies in the Host's history: what "load what is around it"
 *  asks for (Issue #168). */
export interface MessageContextRequest {
  turnId?: string;
  turn?: number;
  documentId?: string;
  textRevision?: string;
}

/** One message or question to go to. A new `nonce` is a new request, for the
 *  same message too. */
export interface MessageFocus extends MessageContextRequest {
  messageId?: string;
  interactionId?: string;
  nonce: number;
}
