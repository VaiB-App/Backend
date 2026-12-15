

import express from "express"
import { connectDB } from "./utils/features.js"
import dotenv from "dotenv"
import { errorMiddleware } from "./middlewares/error.js"
import cookieParser from "cookie-parser"
import { Server } from "socket.io"
import { createServer } from "http"
import cors from "cors"
import { v2 as cloudinary } from "cloudinary"
import {
  CHAT_JOINED,
  CHAT_LEAVED,
  NEW_MESSAGE,
  NEW_MESSAGE_ALERT,
  ONLINE_USERS,
  START_TYPING,
  STOP_TYPING,
  INAPPROPRIATE_MESSAGE,
  SPAM_DETECTED,
  BLOCK_USER,
  BLOCK_USER_RESULT,
  USER_BLOCKED,
  MESSAGE_BLOCKED,
  REPLY_MESSAGE,
  UNBLOCK_USER,
  GET_BLOCKED_USERS,
  MESSAGE_FROM_BLOCKED_USER,
  MESSAGE_READ,
} from "./constants/events.js"
import { getSockets } from "./lib/helper.js"
import { userSocketIDs, userSocketIDSets } from "./lib/socketState.js"
import { Message } from "./models/message.js"
import { CallLog } from "./models/callLog.js"
import { Chat } from "./models/chat.js"
import { corsOptions } from "./constants/config.js"
import { socketAuthenticator } from "./middlewares/auth.js"
import { checkSpamContent, analyzeImageForSpam, checkUserSpamHistory } from "./middlewares/spamFilter.js"
import { handleBlockUser, handleUnblockUser, getBlockedUsers, isUserBlocked } from "./controllers/chat.js"
// Import the new inappropriate content filter functions
import { 
  checkInappropriateContent, 
  blockUserForInappropriate, 
} from "./middlewares/InappropriateContentFilter.js"

import userRoute from "./routes/user.js"
import chatRoute from "./routes/chat.js"
import adminRoute from "./routes/admin.js"


dotenv.config({
  path: "./.env",
})

const mongoURI = process.env.MONGO_URI
const port = process.env.PORT || 3000
const envMode = process.env.NODE_ENV?.trim() || "PRODUCTION"
const adminSecretKey = process.env.ADMIN_SECRET_KEY || "adsasdsdfsdfsdfd"
const onlineUsers = new Set()
const callSessions = new Map()
const gameInvitations = new Map()
const ticTacToeGames = new Map()
const memoryInvitations = new Map()
const memoryGames = new Map()
const winningLines = [
  [0, 1, 2], [3, 4, 5], [6, 7, 8],
  [0, 3, 6], [1, 4, 7], [2, 5, 8],
  [0, 4, 8], [2, 4, 6],
]

const getTicTacToeResult = (board) => {
  const line = winningLines.find(([a, b, c]) => board[a] && board[a] === board[b] && board[b] === board[c])
  return line ? { winner: board[line[0]], winningLine: line } : board.every(Boolean) ? { winner: "draw", winningLine: [] } : null
}

const emitGameState = (game) => {
  io.to(game.sockets).emit("game:state", {
    chatId: game.chatId,
    board: game.board,
    turn: game.turn,
    players: game.players,
    status: game.status,
    winner: game.winner,
    winningLine: game.winningLine,
  })
}

const emitMemoryState = (game) => {
  io.to(game.sockets).emit("memory:state", {
    chatId: game.chatId,
    deck: game.deck,
    matchedIndices: game.matchedIndices,
    flippedIndices: game.flippedIndices,
    turn: game.turn,
    players: game.players,
    scores: game.scores,
    status: game.status,
    winner: game.winner,
    resolving: game.resolving,
    moves: game.moves,
  })
}

connectDB(mongoURI)

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
})



const app = express()
const server = createServer(app)
// const io = new Server(server, {
//   cors: corsOptions,
// })
const io = new Server(server, {
  cors: corsOptions,
});

app.set("io", io)

const writeCallLog = async (session, status, endedAt = new Date()) => {
  try {
    const log = await CallLog.create({
      chat: session.chatId,
      caller: session.callerId,
      receiver: session.calleeId,
      type: session.isVideo ? "video" : "voice",
      status,
      durationSeconds: session.acceptedAt
        ? Math.max(0, Math.floor((endedAt.getTime() - session.acceptedAt.getTime()) / 1000))
        : 0,
      startedAt: session.createdAt,
      endedAt,
    })
    const targetSockets = [...new Set([session.callerSocketId, ...(session.calleeSocketIds || [])].filter(Boolean))]
    io.to(targetSockets).emit("call:log", { chatId: session.chatId, callLogId: log._id.toString() })
    return log
  } catch (error) {
    console.error("Could not save call history", error)
    return null
  }
}

// Using Middlewares Here
app.use(cors(corsOptions))
app.options("*", cors(corsOptions))
app.use(express.json())
app.use(cookieParser())

app.use("/api/v1/user", userRoute)
app.use("/api/v1/chat", chatRoute)
app.use("/api/v1/admin", adminRoute)

app.get("/", (req, res) => {
  res.send("Hello World")
})

io.use((socket, next) => {
  cookieParser()(socket.request, socket.request.res, async (err) => await socketAuthenticator(err, socket, next))
})

io.on("connection", (socket) => {
  const user = socket.user
  const userId = user._id.toString()
  userSocketIDs.set(userId, socket.id)
  const activeSocketIds = userSocketIDSets.get(userId) || new Set()
  activeSocketIds.add(socket.id)
  userSocketIDSets.set(userId, activeSocketIds)

  // Handle reply messages
  socket.on(REPLY_MESSAGE, async ({ chatId, members, message, replyToId, replyToSender, replyToContent }) => {
    try {
      const chat = await Chat.findOne({ _id: chatId, members: user._id }).select("members groupChat")
      if (!chat) return socket.emit(MESSAGE_BLOCKED, { message: "This chat is no longer available." })
      members = chat.members
      if (!chat.groupChat) {
        const otherMemberId = chat.members.find((memberId) => memberId.toString() !== user._id.toString())
        if (otherMemberId && (await isUserBlocked(otherMemberId, user._id) || await isUserBlocked(user._id, otherMemberId))) {
          socket.emit(MESSAGE_BLOCKED, { message: "This message was not sent because one of you has blocked the other." })
          socket.emit(MESSAGE_FROM_BLOCKED_USER, { blockedBy: otherMemberId.toString() })
          return
        }
      }

      // Check if message contains inappropriate content
      const isInappropriate = checkInappropriateContent(message, user._id.toString())
      if (isInappropriate) {
        // Handle inappropriate content
        const sender = {
          _id: user._id,
          name: user.name,
        }

        const recipientMembers = members.filter((id) => id.toString() !== user._id.toString())
        const membersSocket = getSockets(recipientMembers)

        io.to(membersSocket).emit(INAPPROPRIATE_MESSAGE, {
          chatId,
          message: {
            content: message,
            sender,
          },
        })

        // Mark message as inappropriate in database
        const messageForDB = {
          content: message,
          sender: user._id,
          chat: chatId,
          replyTo: replyToId,
          isInappropriate: true,
        }

        try {
          await Message.create(messageForDB)
        } catch (error) {
          console.error("Error saving inappropriate message:", error)
        }

        return // Don't process further if inappropriate content
      }

      // Check if message is spam
      const isSpam = checkSpamContent(message, user._id.toString())
      const hasSpamHistory = await checkUserSpamHistory(user._id)

      // If spam is detected, notify recipients
      if (isSpam || hasSpamHistory) {
        const recipientMembers = members.filter((id) => id.toString() !== user._id.toString())
        const membersSocket = getSockets(recipientMembers)

        io.to(membersSocket).emit(SPAM_DETECTED, {
          chatId,
          message: {
            content: message,
            sender: {
              _id: user._id,
              name: user.name,
            },
          },
        })

        // Mark message as spam in database
        const messageForDB = {
          content: message,
          sender: user._id,
          chat: chatId,
          replyTo: replyToId,
          isSpam: true,
        }

        try {
          await Message.create(messageForDB)
        } catch (error) {
          console.error("Error saving spam message:", error)
        }

        return // Don't process further if spam
      }

      // Create message for real-time display
      const messageForRealTime = {
        content: message,
        sender: {
          _id: user._id,
          name: user.name,
        },
        chat: chatId,
        createdAt: new Date().toISOString(),
        replyTo: replyToId,
        replyToMessage: {
          _id: replyToId,
          content: replyToContent,
          sender: replyToSender,
        },
      }

      // Create message for database
      const messageForDB = {
        content: message,
        sender: user._id,
        chat: chatId,
        replyTo: replyToId,
      }

      // Send to all members
      try {
        const savedMessage = await Message.create(messageForDB)
        messageForRealTime._id = savedMessage._id.toString()
        const membersSocket = getSockets(members)
        io.to(membersSocket).emit(REPLY_MESSAGE, { chatId, message: messageForRealTime })
        io.to(membersSocket).emit(NEW_MESSAGE_ALERT, { chatId })
      } catch (error) {
        console.error("Error creating message:", error)
      }
    } catch (error) {
      console.error("Error in REPLY_MESSAGE event:", error)
    }
  })

  socket.on(NEW_MESSAGE, async ({ chatId, members, message, attachments = [] }) => {
    try {
      const chat = await Chat.findOne({ _id: chatId, members: user._id }).select("members groupChat")
      if (!chat) return socket.emit(MESSAGE_BLOCKED, { message: "This chat is no longer available." })
      members = chat.members
      if (!chat.groupChat) {
        const otherMemberId = chat.members.find((memberId) => memberId.toString() !== user._id.toString())
        if (otherMemberId && (await isUserBlocked(otherMemberId, user._id) || await isUserBlocked(user._id, otherMemberId))) {
          socket.emit(MESSAGE_BLOCKED, { message: "This message was not sent because one of you has blocked the other." })
          socket.emit(MESSAGE_FROM_BLOCKED_USER, { blockedBy: otherMemberId.toString() })
          return
        }
      }

      // Check if message contains inappropriate content
      const isInappropriate = checkInappropriateContent(message, user._id.toString())
      if (isInappropriate) {
        // Get the sender's information
        const sender = {
          _id: user._id,
          name: user.name,
        }

        // Notify the recipients about inappropriate content
        const recipientMembers = members.filter((id) => id.toString() !== user._id.toString())
        const membersSocket = getSockets(recipientMembers)

        io.to(membersSocket).emit(INAPPROPRIATE_MESSAGE, {
          chatId,
          message: {
            content: message,
            sender,
          },
        })

        // Mark message as inappropriate in database
        const messageForDB = {
          content: message,
          sender: user._id,
          chat: chatId,
          isInappropriate: true,
        }

        if (attachments && attachments.length > 0) {
          messageForDB.attachments = attachments
        }

        try {
          await Message.create(messageForDB)
        } catch (error) {
          console.error("Error saving inappropriate message:", error)
        }

        return // Don't process further if inappropriate content
      }

      // NEW: Check if message is spam
      const isSpam = checkSpamContent(message, user._id.toString())
      let isImageSpam = false

      // Check if there are image attachments to analyze
      if (attachments && attachments.length > 0) {
        for (const attachment of attachments) {
          if (
            attachment.url &&
            (attachment.url.endsWith(".jpg") ||
              attachment.url.endsWith(".jpeg") ||
              attachment.url.endsWith(".png") ||
              attachment.url.endsWith(".gif"))
          ) {
            isImageSpam = await analyzeImageForSpam(attachment.url)
            if (isImageSpam) break
          }
        }
      }

      // Also check user's spam history
      const hasSpamHistory = await checkUserSpamHistory(user._id)

      // If spam is detected, notify recipients
      if (isSpam || isImageSpam || hasSpamHistory) {
        const recipientMembers = members.filter((id) => id.toString() !== user._id.toString())
        const membersSocket = getSockets(recipientMembers)

        io.to(membersSocket).emit(SPAM_DETECTED, {
          chatId,
          message: {
            content: message,
            sender: {
              _id: user._id,
              name: user.name,
            },
          },
        })

        // Mark message as spam in database
        const messageForDB = {
          content: message,
          sender: user._id,
          chat: chatId,
          isSpam: true,
        }

        if (attachments && attachments.length > 0) {
          messageForDB.attachments = attachments
        }

        try {
          await Message.create(messageForDB)
        } catch (error) {
          console.error("Error saving spam message:", error)
        }

        return // Don't process further if spam
      }

      // Continue with normal message processing
      const messageForRealTime = {
        content: message,
        sender: {
          _id: user._id,
          name: user.name,
        },
        chat: chatId,
        createdAt: new Date().toISOString(),
      }

      if (attachments && attachments.length > 0) {
        messageForRealTime.attachments = attachments
      }

      const messageForDB = {
        content: message,
        sender: user._id,
        chat: chatId,
      }

      if (attachments && attachments.length > 0) {
        messageForDB.attachments = attachments
      }

      try {
        const savedMessage = await Message.create(messageForDB)
        messageForRealTime._id = savedMessage._id.toString()
        const membersSocket = getSockets(members)
        io.to(membersSocket).emit(NEW_MESSAGE, { chatId, message: messageForRealTime })
        io.to(membersSocket).emit(NEW_MESSAGE_ALERT, { chatId })
      } catch (error) {
        console.error("Error creating message:", error)
      }
    } catch (error) {
      console.error("Error in NEW_MESSAGE event:", error)
    }
  })

  socket.on(START_TYPING, ({ members, chatId }) => {
    try {
      const membersSockets = getSockets(members)
      socket.to(membersSockets).emit(START_TYPING, { chatId, senderId: user._id.toString() })
    } catch (error) {
      console.error("Error in START_TYPING event:", error)
    }
  })

  socket.on(STOP_TYPING, ({ members, chatId }) => {
    try {
      const membersSockets = getSockets(members)
      socket.to(membersSockets).emit(STOP_TYPING, { chatId, senderId: user._id.toString() })
    } catch (error) {
      console.error("Error in STOP_TYPING event:", error)
    }
  })

  socket.on(MESSAGE_READ, async ({ chatId } = {}) => {
    try {
      if (!chatId) return
      const chat = await Chat.findOne({ _id: chatId, members: user._id }).select("_id")
      if (!chat) return

      const unreadMessages = await Message.find({
        chat: chatId,
        sender: { $ne: user._id },
        readBy: { $ne: user._id },
      }).select("_id sender").lean()

      if (!unreadMessages.length) return

      await Message.updateMany(
        { _id: { $in: unreadMessages.map(({ _id }) => _id) } },
        { $addToSet: { readBy: user._id } },
      )

      const messagesBySender = new Map()
      unreadMessages.forEach(({ _id, sender }) => {
        const senderId = sender.toString()
        if (!messagesBySender.has(senderId)) messagesBySender.set(senderId, [])
        messagesBySender.get(senderId).push(_id.toString())
      })

      messagesBySender.forEach((messageIds, senderId) => {
        io.to(getSockets([senderId])).emit(MESSAGE_READ, {
          chatId: chat._id.toString(),
          messageIds,
          readerId: user._id.toString(),
        })
      })
    } catch (error) {
      console.error("Error marking messages as read:", error)
    }
  })

  socket.on(CHAT_JOINED, ({ userId, members }) => {
    try {
      onlineUsers.add(userId.toString())

      const membersSocket = getSockets(members)
      io.to(membersSocket).emit(ONLINE_USERS, Array.from(onlineUsers))
    } catch (error) {
      console.error("Error in CHAT_JOINED event:", error)
    }
  })

  socket.on(CHAT_LEAVED, ({ userId, members }) => {
    try {
      onlineUsers.delete(userId.toString())

      const membersSocket = getSockets(members)
      io.to(membersSocket).emit(ONLINE_USERS, Array.from(onlineUsers))
    } catch (error) {
      console.error("Error in CHAT_LEAVED event:", error)
    }
  })

  // Block user handler
  socket.on(BLOCK_USER, async ({ userId, chatId } = {}) => {
    try {
      if (!userId || userId.toString() === user._id.toString()) {
        socket.emit(BLOCK_USER_RESULT, { success: false, message: "Choose another user to block." })
        return
      }
      if (chatId) {
        const chat = await Chat.findOne({ _id: chatId, members: { $all: [user._id, userId] } }).select("_id")
        if (!chat) {
          socket.emit(BLOCK_USER_RESULT, { success: false, message: "That user is not part of this chat." })
          return
        }
      }
      const result = await handleBlockUser(user._id, userId)
      socket.emit(BLOCK_USER_RESULT, { ...result, chatId })
      if (result.success) {
        const actorSockets = Array.from(userSocketIDSets.get(user._id.toString()) || [])
        const targetSockets = Array.from(userSocketIDSets.get(userId.toString()) || [])
        const refreshedUsers = await getBlockedUsers(user._id)
        for (const actorSocketId of actorSockets) {
          if (actorSocketId !== socket.id) io.to(actorSocketId).emit(BLOCK_USER_RESULT, { ...result, chatId })
          io.to(actorSocketId).emit("blocked-users-response", { blockedUsers: refreshedUsers.blockedUsers || [] })
        }
        for (const targetSocketId of targetSockets) {
          io.to(targetSocketId).emit(USER_BLOCKED, {
            chatId,
            blockedBy: { _id: user._id.toString(), name: user.name },
          })
        }
        for (const actorSocketId of actorSockets) {
          io.to(actorSocketId).emit(USER_BLOCKED, {
            chatId,
            blockedBy: { _id: user._id.toString(), name: user.name },
          })
        }
      }
    } catch (error) {
      console.error("Error in BLOCK_USER event:", error)
      socket.emit(BLOCK_USER_RESULT, { success: false, message: "Could not block this user. Please try again.", chatId })
    }
  })

  // Unblock user handler
  socket.on(UNBLOCK_USER, async ({ userId } = {}) => {
    try {
      const targetId = String(userId || "")
      if (!/^[a-f\d]{24}$/i.test(targetId) || targetId === user._id.toString()) {
        socket.emit("user-unblocked", { success: false, userId: targetId, message: "Choose a valid user to unblock." })
        return
      }

      const result = await handleUnblockUser(user._id, targetId)
      socket.emit("user-unblocked", { ...result, userId: targetId })
      if (!result.success) return

      const refreshedUsers = await getBlockedUsers(user._id)
      for (const actorSocketId of userSocketIDSets.get(user._id.toString()) || []) {
        if (actorSocketId !== socket.id) {
          io.to(actorSocketId).emit("user-unblocked", { ...result, userId: targetId })
          io.to(actorSocketId).emit("blocked-users-response", { blockedUsers: refreshedUsers.blockedUsers || [] })
        }
      }
      for (const targetSocketId of userSocketIDSets.get(targetId) || []) {
        io.to(targetSocketId).emit("user-unblocked-by-peer", { userId: user._id.toString() })
      }
    } catch (error) {
      console.error("Error in UNBLOCK_USER event:", error)
      socket.emit("user-unblocked", { success: false, userId, message: "Could not unblock this user." })
    }
  })

  // Get blocked users handler
  socket.on(GET_BLOCKED_USERS, async ({ chatId } = {}) => {
    try {
      const result = await getBlockedUsers(user._id)
      const blockedUsers = result.blockedUsers || []
      let blockedByPeer = false
      if (chatId) {
        const chat = await Chat.findOne({ _id: chatId, members: user._id, groupChat: false }).select("members")
        const peerId = chat?.members.find((memberId) => memberId.toString() !== user._id.toString())
        if (peerId) blockedByPeer = await isUserBlocked(peerId, user._id)
      }
      const activeSockets = Array.from(userSocketIDSets.get(user._id.toString()) || [socket.id])
      for (const activeSocketId of activeSockets) io.to(activeSocketId).emit("blocked-users-response", { blockedUsers, chatId, blockedByPeer })
    } catch (error) {
      console.error("Error in GET_BLOCKED_USERS event:", error)
      socket.emit("blocked-users-response", { blockedUsers: [] })
    }
  })

  // Call invitations and WebRTC signaling are relayed through Socket.IO.
  socket.on("call:request", async (data = {}) => {
    const callId = String(data.callId || "")
    const recipientId = String(data.to || "")
    const chatId = String(data.chatId || "")
    const callerId = user._id.toString()
    if (!callId || !recipientId || !chatId || recipientId === callerId || callSessions.has(callId)) return

    try {
      const chat = await Chat.findOne({
        _id: chatId,
        members: { $all: [user._id, recipientId] },
        groupChat: false,
      }).select("_id")
      const recipientSocketIds = Array.from(userSocketIDSets.get(recipientId) || [])
        .filter((socketId) => io.sockets.sockets.has(socketId))
      // Keep the legacy map as a fallback for sockets registered before the
      // multi-socket set was populated (for example during a rolling restart).
      const legacyRecipientSocketId = userSocketIDs.get(recipientId)
      if (!recipientSocketIds.length && legacyRecipientSocketId && io.sockets.sockets.has(legacyRecipientSocketId)) {
        recipientSocketIds.push(legacyRecipientSocketId)
      }
      if (!chat || !recipientSocketIds.length) {
        if (chat) {
          await writeCallLog({
            callId,
            chatId,
            callerId,
            calleeId: recipientId,
            callerSocketId: socket.id,
            calleeSocketIds: [],
            isVideo: Boolean(data.isVideo),
            createdAt: new Date(),
          }, "missed")
        }
        socket.emit("call:reject", { callId, reason: "offline" })
        return
      }

      const session = {
        callId,
        chatId,
        callerId,
        calleeId: recipientId,
        isVideo: Boolean(data.isVideo),
        createdAt: new Date(),
        acceptedAt: null,
        callerSocketId: socket.id,
        calleeSocketIds: recipientSocketIds,
        status: "ringing",
        timeout: null,
      }
      callSessions.set(callId, session)
      session.timeout = setTimeout(() => {
        if (callSessions.get(callId) !== session || session.status !== "ringing") return
        callSessions.delete(callId)
        writeCallLog(session, "missed")
        io.to(session.callerSocketId).emit("call:end", { callId, reason: "timeout" })
        io.to(session.calleeSocketIds).emit("call:end", { callId, reason: "timeout" })
      }, 60000)

      io.to(recipientSocketIds).emit("call:request", {
        callId,
        chatId,
        from: callerId,
        fromName: user.name,
        isVideo: Boolean(data.isVideo),
      })
    } catch (error) {
      console.error("Could not start call", error)
      socket.emit("call:reject", { callId, reason: "unavailable" })
    }
  })

  // Chat scoped tic-tac-toe invitations and server-authoritative moves.
  socket.on("game:invite", async ({ chatId } = {}) => {
    const id = String(chatId || "")
    const inviterId = user._id.toString()
    try {
      const chat = await Chat.findOne({ _id: id, members: user._id, groupChat: false }).select("members")
      if (!chat) return socket.emit("game:error", { chatId: id, message: "This game is available in one-to-one chats only." })
      const opponentId = chat.members.find((memberId) => memberId.toString() !== inviterId)?.toString()
      const opponentSockets = userSocketIDSets.get(opponentId)
      const liveOpponentSockets = Array.from(opponentSockets || []).filter((socketId) => io.sockets.sockets.has(socketId))
      if (!liveOpponentSockets.length) return socket.emit("game:error", { chatId: id, message: "Your chat partner is offline." })
      // A previous tab/session may have left an in-memory game behind. A new
      // invitation always starts a fresh match after the recipient accepts.
      ticTacToeGames.delete(id)
      const previousInvitation = gameInvitations.get(id)
      if (previousInvitation) {
        const previousPlayers = [previousInvitation.inviterId, previousInvitation.opponentId]
        for (const playerId of previousPlayers) {
          const playerSockets = Array.from(userSocketIDSets.get(playerId) || []).filter((socketId) => io.sockets.sockets.has(socketId))
          io.to(playerSockets).emit("game:cancelled", { chatId: id })
        }
      }

      const invitation = { chatId: id, gameType: "tic-tac-toe", inviterId, inviterName: user.name, opponentId, createdAt: Date.now() }
      gameInvitations.set(id, invitation)
      io.to(liveOpponentSockets).emit("game:invitation", invitation)
      socket.emit("game:invitation-sent", { chatId: id, opponentId })
    } catch (error) {
      console.error("Could not invite chat partner to game", error)
      socket.emit("game:error", { chatId: id, message: "Could not send the game invitation." })
    }
  })

  socket.on("game:respond", async ({ chatId, accepted } = {}) => {
    const id = String(chatId || "")
    const invitation = gameInvitations.get(id)
    if (!invitation || invitation.opponentId !== user._id.toString()) return
    try {
      const chat = await Chat.findOne({ _id: id, members: user._id, groupChat: false }).select("_id")
      if (!chat) return
      gameInvitations.delete(id)
      const inviterSockets = Array.from(userSocketIDSets.get(invitation.inviterId) || []).filter((socketId) => io.sockets.sockets.has(socketId))
      if (!accepted) {
        io.to(inviterSockets).emit("game:declined", { chatId: id, by: user.name })
        return
      }
      const players = { [invitation.inviterId]: "X", [invitation.opponentId]: "O" }
      // Always create a clean board when the receiver accepts this invitation.
      const game = {
        chatId: id,
        players,
        sockets: [...new Set([...inviterSockets, socket.id])],
        board: Array(9).fill(null),
        turn: invitation.inviterId,
        status: "playing",
        winner: null,
        winningLine: [],
      }
      ticTacToeGames.set(id, game)
      for (const playerSocketId of game.sockets) {
        io.sockets.sockets.get(playerSocketId)?.emit("game:invitation-accepted", { chatId: id, gameType: "tic-tac-toe" })
      }
      emitGameState(game)
    } catch (error) {
      console.error("Could not accept game invitation", error)
    }
  })

  socket.on("memory:invite", async ({ chatId } = {}) => {
    const id = String(chatId || "")
    const inviterId = user._id.toString()
    try {
      const chat = await Chat.findOne({ _id: id, members: user._id, groupChat: false }).select("members")
      if (!chat) return socket.emit("game:error", { chatId: id, gameType: "memory", message: "This game is available in one-to-one chats only." })
      const opponentId = chat.members.find((memberId) => memberId.toString() !== inviterId)?.toString()
      const liveOpponentSockets = Array.from(userSocketIDSets.get(opponentId) || []).filter((socketId) => io.sockets.sockets.has(socketId))
      if (!liveOpponentSockets.length) return socket.emit("game:error", { chatId: id, gameType: "memory", message: "Your chat partner is offline." })
      memoryGames.get(id)?.resolveTimer && clearTimeout(memoryGames.get(id).resolveTimer)
      memoryGames.delete(id)
      const pending = memoryInvitations.get(id)
      if (pending) {
        for (const playerId of [pending.inviterId, pending.opponentId]) {
          const ids = Array.from(userSocketIDSets.get(playerId) || []).filter((socketId) => io.sockets.sockets.has(socketId))
          io.to(ids).emit("game:cancelled", { chatId: id, gameType: "memory" })
        }
      }
      const invitation = { chatId: id, gameType: "memory", inviterId, inviterName: user.name, opponentId, createdAt: Date.now() }
      memoryInvitations.set(id, invitation)
      io.to(liveOpponentSockets).emit("game:invitation", invitation)
      socket.emit("game:invitation-sent", { chatId: id, gameType: "memory", opponentId })
    } catch (error) {
      console.error("Could not invite chat partner to memory game", error)
      socket.emit("game:error", { chatId: id, gameType: "memory", message: "Could not send the game invitation." })
    }
  })

  socket.on("memory:respond", async ({ chatId, accepted } = {}) => {
    const id = String(chatId || "")
    const invitation = memoryInvitations.get(id)
    if (!invitation || invitation.opponentId !== user._id.toString()) return
    try {
      const chat = await Chat.findOne({ _id: id, members: user._id, groupChat: false }).select("_id")
      if (!chat) return
      memoryInvitations.delete(id)
      const inviterSockets = Array.from(userSocketIDSets.get(invitation.inviterId) || []).filter((socketId) => io.sockets.sockets.has(socketId))
      if (!accepted) {
        io.to(inviterSockets).emit("game:declined", { chatId: id, gameType: "memory", by: user.name })
        return
      }
      const players = { [invitation.inviterId]: "X", [invitation.opponentId]: "O" }
      const deck = Array.from({ length: 8 }, (_, index) => [index + 1, index + 1]).flat().sort(() => Math.random() - 0.5)
      const game = {
        chatId: id,
        players,
        sockets: [...new Set([...inviterSockets, socket.id])],
        deck,
        matchedIndices: [],
        flippedIndices: [],
        turn: invitation.inviterId,
        scores: { [invitation.inviterId]: 0, [invitation.opponentId]: 0 },
        status: "playing",
        winner: null,
        resolving: false,
        resolveTimer: null,
        moves: 0,
      }
      memoryGames.set(id, game)
      for (const playerSocketId of game.sockets) {
        io.sockets.sockets.get(playerSocketId)?.emit("memory:invitation-accepted", { chatId: id, gameType: "memory" })
      }
      emitMemoryState(game)
    } catch (error) {
      console.error("Could not accept memory game invitation", error)
    }
  })

  socket.on("memory:flip", ({ chatId, index } = {}) => {
    const id = String(chatId || "")
    const game = memoryGames.get(id)
    const playerId = user._id.toString()
    if (!game || game.status !== "playing" || game.turn !== playerId || game.resolving) return
    if (!Number.isInteger(index) || index < 0 || index >= game.deck.length) return
    if (game.matchedIndices.includes(index) || game.flippedIndices.includes(index)) return

    game.flippedIndices.push(index)
    if (game.flippedIndices.length === 1) {
      emitMemoryState(game)
      return
    }

    game.moves += 1
    const [first, second] = game.flippedIndices
    if (game.deck[first] === game.deck[second]) {
      game.matchedIndices.push(first, second)
      game.scores[playerId] += 1
      game.flippedIndices = []
      if (game.matchedIndices.length === game.deck.length) {
        game.status = "finished"
        const [xId, oId] = Object.keys(game.players)
        game.winner = game.scores[xId] === game.scores[oId] ? "draw" : game.scores[xId] > game.scores[oId] ? xId : oId
      }
      emitMemoryState(game)
      return
    }

    game.resolving = true
    emitMemoryState(game)
    game.resolveTimer = setTimeout(() => {
      if (memoryGames.get(id) !== game || game.status !== "playing") return
      game.flippedIndices = []
      game.resolving = false
      game.turn = Object.keys(game.players).find((id) => id !== playerId)
      emitMemoryState(game)
    }, 1100)
  })

  socket.on("memory:restart", ({ chatId } = {}) => {
    const id = String(chatId || "")
    const game = memoryGames.get(id)
    const playerId = user._id.toString()
    if (!game || game.status !== "finished" || !game.players[playerId]) return
    game.deck = Array.from({ length: 8 }, (_, index) => [index + 1, index + 1]).flat().sort(() => Math.random() - 0.5)
    game.matchedIndices = []
    game.flippedIndices = []
    game.turn = Object.keys(game.players).find((id) => game.players[id] === "X")
    game.scores = Object.fromEntries(Object.keys(game.players).map((id) => [id, 0]))
    game.status = "playing"
    game.winner = null
    game.resolving = false
    game.moves = 0
    emitMemoryState(game)
  })

  socket.on("memory:leave", ({ chatId } = {}) => {
    const id = String(chatId || "")
    const playerId = user._id.toString()
    const pending = memoryInvitations.get(id)
    if (pending && [pending.inviterId, pending.opponentId].includes(playerId)) {
      memoryInvitations.delete(id)
      const otherId = pending.inviterId === playerId ? pending.opponentId : pending.inviterId
      const ids = Array.from(userSocketIDSets.get(otherId) || []).filter((socketId) => io.sockets.sockets.has(socketId))
      io.to(ids).emit("game:cancelled", { chatId: id, gameType: "memory" })
    }
    const game = memoryGames.get(id)
    if (!game?.players[playerId]) return
    clearTimeout(game.resolveTimer)
    const otherId = Object.keys(game.players).find((id) => id !== playerId)
    const ids = Array.from(userSocketIDSets.get(otherId) || []).filter((socketId) => io.sockets.sockets.has(socketId))
    io.to(ids).emit("game:ended", { chatId: id, gameType: "memory", reason: game.status === "playing" ? "opponent-left" : "match-closed" })
    memoryGames.delete(id)
  })

  socket.on("memory:sync", ({ chatId } = {}) => {
    const id = String(chatId || "")
    const playerId = user._id.toString()
    const game = memoryGames.get(id)
    if (game?.players[playerId]) {
      game.sockets = [...new Set([...game.sockets, socket.id])]
      socket.emit("memory:state", {
        chatId: game.chatId,
        deck: game.deck,
        matchedIndices: game.matchedIndices,
        flippedIndices: game.flippedIndices,
        turn: game.turn,
        players: game.players,
        scores: game.scores,
        status: game.status,
        winner: game.winner,
        resolving: game.resolving,
        moves: game.moves,
      })
    } else if (memoryInvitations.get(id)?.opponentId === playerId) {
      socket.emit("game:invitation", memoryInvitations.get(id))
    }
  })

  socket.on("game:move", ({ chatId, index } = {}) => {
    const id = String(chatId || "")
    const game = ticTacToeGames.get(id)
    const playerId = user._id.toString()
    if (!game || game.status !== "playing" || game.turn !== playerId) return
    if (!Number.isInteger(index) || index < 0 || index > 8 || game.board[index] !== null) return
    game.board[index] = game.players[playerId]
    const result = getTicTacToeResult(game.board)
    if (result) {
      game.status = "finished"
      game.winner = result.winner === "draw" ? "draw" : playerId
      game.winningLine = result.winningLine
    } else {
      game.turn = Object.keys(game.players).find((id) => id !== playerId)
    }
    emitGameState(game)
  })

  socket.on("game:restart", ({ chatId } = {}) => {
    const id = String(chatId || "")
    const game = ticTacToeGames.get(id)
    const playerId = user._id.toString()
    if (!game || game.status !== "finished" || !game.players[playerId]) return
    game.board = Array(9).fill(null)
    game.turn = Object.keys(game.players).find((id) => game.players[id] === "X")
    game.status = "playing"
    game.winner = null
    game.winningLine = []
    emitGameState(game)
  })

  socket.on("game:leave", ({ chatId } = {}) => {
    const id = String(chatId || "")
    const playerId = user._id.toString()
    const invitation = gameInvitations.get(id)
    if (invitation && [invitation.inviterId, invitation.opponentId].includes(playerId)) {
      gameInvitations.delete(id)
      const otherId = invitation.inviterId === playerId ? invitation.opponentId : invitation.inviterId
      const otherSockets = Array.from(userSocketIDSets.get(otherId) || []).filter((socketId) => io.sockets.sockets.has(socketId))
      io.to(otherSockets).emit("game:cancelled", { chatId: id })
    }
    const game = ticTacToeGames.get(id)
    if (game?.players[playerId]) {
      const otherId = Object.keys(game.players).find((id) => id !== playerId)
      const otherSockets = Array.from(userSocketIDSets.get(otherId) || []).filter((socketId) => io.sockets.sockets.has(socketId))
      io.to(otherSockets).emit("game:ended", {
        chatId: id,
        reason: game.status === "playing" ? "opponent-left" : "match-closed",
      })
      ticTacToeGames.delete(id)
    }
  })

  socket.on("game:sync", async ({ chatId } = {}) => {
    const id = String(chatId || "")
    const playerId = user._id.toString()
    const game = ticTacToeGames.get(id)
    if (game?.players[playerId]) {
      const playerSockets = Array.from(userSocketIDSets.get(playerId) || []).filter((socketId) => io.sockets.sockets.has(socketId))
      game.sockets = [...new Set([...game.sockets, ...playerSockets])]
      socket.emit("game:state", {
        chatId: game.chatId,
        board: game.board,
        turn: game.turn,
        players: game.players,
        status: game.status,
        winner: game.winner,
        winningLine: game.winningLine,
      })
      return
    }
    const invitation = gameInvitations.get(id)
    if (invitation?.opponentId === playerId) socket.emit("game:invitation", invitation)
  })

  const forwardCallEvent = (event, getPayload) => {
    socket.on(event, (data = {}) => {
      const session = callSessions.get(String(data.callId || ""))
      if (!session) return

      const fromCaller = session.callerSocketId === socket.id
      const fromCallee = session.calleeSocketIds.includes(socket.id)
      if (!fromCaller && !fromCallee) return
      const peerId = fromCaller ? session.calleeId : session.callerId
      const targetSocketId = fromCaller ? session.calleeSocketIds : session.callerSocketId
      if (data.to && String(data.to) !== peerId) return

      if (event === "call:accept") {
        if (!fromCallee || session.status !== "ringing") return
        session.status = "active"
        session.acceptedAt = new Date()
        clearTimeout(session.timeout)
      } else if (event !== "call:reject" && event !== "call:end" && session.status !== "active") {
        return
      }

      io.to(targetSocketId).emit(event, { callId: session.callId, ...getPayload(data, user) })
      if (event === "call:reject" || event === "call:end") {
        clearTimeout(session.timeout)
        const logStatus = event === "call:reject"
          ? (data.reason === "declined" ? "declined" : "missed")
          : session.acceptedAt
            ? "completed"
            : data.reason === "media-error"
              ? "failed"
              : "missed"
        writeCallLog(session, logStatus)
        callSessions.delete(session.callId)
      }
    })
  }

  forwardCallEvent("call:accept", () => ({}))
  forwardCallEvent("call:reject", (data) => ({ reason: data.reason || "declined" }))
  forwardCallEvent("call:end", (data) => ({ reason: data.reason || "ended" }))
  forwardCallEvent("call:ready", (_data, sender) => ({ userId: sender._id.toString() }))
  forwardCallEvent("call:offer", (data) => ({ description: data.description }))
  forwardCallEvent("call:answer", (data) => ({ description: data.description }))
  forwardCallEvent("call:ice-candidate", (data) => ({ candidate: data.candidate }))
  socket.on("disconnect", () => {
    try {
      const userId = user._id.toString()
      const activeSocketIds = userSocketIDSets.get(userId)
      activeSocketIds?.delete(socket.id)
      if (activeSocketIds?.size) {
        userSocketIDs.set(userId, activeSocketIds.values().next().value)
      } else {
        userSocketIDSets.delete(userId)
        userSocketIDs.delete(userId)
        onlineUsers.delete(userId)
        for (const [chatId, game] of ticTacToeGames) {
          if (game.status !== "playing" || !game.players[userId]) continue
          const otherId = Object.keys(game.players).find((id) => id !== userId)
          const otherSockets = Array.from(userSocketIDSets.get(otherId) || []).filter((socketId) => io.sockets.sockets.has(socketId))
          io.to(otherSockets).emit("game:ended", { chatId, reason: "opponent-left" })
          ticTacToeGames.delete(chatId)
        }
        for (const [chatId, game] of memoryGames) {
          if (game.status !== "playing" || !game.players[userId]) continue
          clearTimeout(game.resolveTimer)
          const otherId = Object.keys(game.players).find((id) => id !== userId)
          const otherSockets = Array.from(userSocketIDSets.get(otherId) || []).filter((socketId) => io.sockets.sockets.has(socketId))
          io.to(otherSockets).emit("game:ended", { chatId, gameType: "memory", reason: "opponent-left" })
          memoryGames.delete(chatId)
        }
      }
      for (const [callId, session] of callSessions) {
        if (session.callerSocketId !== socket.id && !session.calleeSocketIds.includes(socket.id)) continue
        const peerSocketId = session.callerSocketId === socket.id ? session.calleeSocketIds : session.callerSocketId
        clearTimeout(session.timeout)
        writeCallLog(session, session.acceptedAt ? "completed" : "missed")
        io.to(peerSocketId).emit("call:end", { callId, reason: "disconnected" })
        callSessions.delete(callId)
      }
      socket.broadcast.emit(ONLINE_USERS, Array.from(onlineUsers))
    } catch (error) {
      console.error("Error in disconnect event:", error)
    }
  })

  // Add a new socket event handler for blocking users due to inappropriate content
  socket.on("block-for-inappropriate", async ({ userId }) => {
    try {
      const success = await blockUserForInappropriate(userId, user._id.toString())

      if (success) {
        // Notify the blocked user
        const blockedUserSocketIds = Array.from(userSocketIDSets.get(userId.toString()) || [])

        if (blockedUserSocketIds.length) {
          io.to(blockedUserSocketIds).emit(USER_BLOCKED, {
            blockedBy: {
              _id: user._id,
              name: user.name,
            },
            reason: "inappropriate content"
          })
        }

        // Notify the user who blocked
        socket.emit(MESSAGE_BLOCKED, {
          message: `You have successfully blocked the user for inappropriate content.`,
          blockedUserId: userId,
        })
      }
    } catch (error) {
      console.error("Error blocking user for inappropriate content:", error)
      socket.emit(MESSAGE_BLOCKED, {
        message: `Failed to block user. Please try again.`,
        error: true,
      })
    }
  })
})

app.use(errorMiddleware)

server.listen(port, () => {
  console.log(`Server is running on port ${port} in ${envMode} Mode`)
})

export { envMode, adminSecretKey, userSocketIDs, userSocketIDSets }
