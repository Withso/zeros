import * as notes from "../../next/around/chat-note-words";
import { forgetNote, noteSent, sayInChat, showsNotes, solves } from "../../next/around/chat-notes";
import { sayInCorner } from "../../next/around/corner";
import { sayNotSent } from "../../next/around/say-not-sent";

/** What the chat says its notes with, for the tests that run a part of agent-chat.tsx by itself. No new chat is there, so each goes to today's corner. */
export const CHAT_NOTES = { notes, forgetNote, noteSent, sayInChat, showsNotes, solves, sayInCorner, sayNotSent };
