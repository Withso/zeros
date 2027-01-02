import { ChatAsks as AsksToday } from "./chat-asks";
import { ChatBeside as BesideToday } from "./chat-beside";
import { ChatBox as BoxToday } from "./chat-box";
import { ChatHeader as HeaderToday } from "./chat-header";
import { ChatTurns as TurnsToday } from "./chat-turns";
import { NextChatAsks } from "./next/asks/chat-asks";
import { NextChatBeside } from "./next/around/chat-beside";
import { NextChatBox } from "./next/box/chat-box";
import { NextChatHeader } from "./next/around/chat-header";
import { NextChatTurns } from "./next/chat/chat-turns";
import { twoSides } from "./two-sides";

/** The places of a chat, from top to bottom. AgentChat keeps the state and hands each of them its values. */
export const ChatHeader = twoSides(HeaderToday, NextChatHeader);
export const ChatTurns = twoSides(TurnsToday, NextChatTurns);
export const ChatBeside = twoSides(BesideToday, NextChatBeside);
export const ChatAsks = twoSides(AsksToday, NextChatAsks);
/** Another computer's chat uses this one too. */
export const ChatBox = twoSides(BoxToday, NextChatBox);
