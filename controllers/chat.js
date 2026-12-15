import { TryCatch } from "../middlewares/error.js";
import { ErrorHandler } from "../utils/utility.js";
import { Chat } from "../models/Chat.js";
import {
  deletFilesFromCloudinary,
  emitEvent,
  uploadFilesToCloudinary,
} from "../utils/features.js";
import {
  ALERT,
  NEW_MESSAGE,
  NEW_MESSAGE_ALERT,
  REFETCH_CHATS,
} from "../constants/events.js";
import { getOtherMember } from "../lib/helper.js";
import { User } from "../models/user.js";
import { Message } from "../models/message.js";
import { Request } from "../models/request.js";

const newGroupChat = TryCatch(async (req, res, next) => {
  const { name, members } = req.body;

  const allMembers = [...members, req.user];

  await Chat.create({
    name,
    groupChat: true,
    creator: req.user,
    members: allMembers,
  });

  emitEvent(req, ALERT, allMembers, `Welcome to ${name} group`);
  emitEvent(req, REFETCH_CHATS, members);

  return res.status(201).json({
    success: true,
    message: "Group Created",
  });
});

const getMyChats = TryCatch(async (req, res, next) => {
  const chats = await Chat.find({ members: req.user }).populate(
    "members",
    "name avatar"
  );

  const lastMessages = chats.length
    ? await Message.aggregate([
        { $match: { chat: { $in: chats.map(({ _id }) => _id) } } },
        { $sort: { createdAt: -1 } },
        { $group: {
          _id: "$chat",
          content: { $first: "$content" },
          attachments: { $first: "$attachments" },
          createdAt: { $first: "$createdAt" },
          sender: { $first: "$sender" },
        } },
      ])
    : [];
  const lastMessageByChat = new Map(lastMessages.map((message) => [message._id.toString(), message]));

  const transformedChats = chats.map(({ _id, name, members, groupChat }) => {
    const otherMember = getOtherMember(members, req.user);
    const lastMessage = lastMessageByChat.get(_id.toString());

    return {
      _id,
      groupChat,
      avatar: groupChat
        ? members.slice(0, 3).map(({ avatar }) => avatar.url)
        : [otherMember.avatar.url],
      name: groupChat ? name : otherMember.name,
      members: members.reduce((prev, curr) => {
        if (curr._id.toString() !== req.user.toString()) {
          prev.push(curr._id);
        }
        return prev;
      }, []),
      lastMessage: lastMessage ? {
        text: lastMessage.content || (lastMessage.attachments?.length ? "Sent an attachment" : ""),
        createdAt: lastMessage.createdAt,
        senderId: lastMessage.sender?.toString(),
      } : null,
    };
  });

  return res.status(200).json({
    success: true,
    chats: transformedChats,
  });
});

const getMyGroups = TryCatch(async (req, res, next) => {
  const chats = await Chat.find({
    members: req.user,
    groupChat: true,
    creator: req.user,
  }).populate("members", "name avatar");

  const groups = chats.map(({ members, _id, groupChat, name }) => ({
    _id,
    groupChat,
    name,
    avatar: members.slice(0, 3).map(({ avatar }) => avatar.url),
  }));

  return res.status(200).json({
    success: true,
    groups,
  });
});

const addMembers = TryCatch(async (req, res, next) => {
  const { chatId, members } = req.body;

  const chat = await Chat.findById(chatId);

  if (!chat) return next(new ErrorHandler("Chat not found", 404));

  if (!chat.groupChat)
    return next(new ErrorHandler("This is not a group chat", 400));

  if (chat.creator.toString() !== req.user.toString())
    return next(new ErrorHandler("You are not allowed to add members", 403));

  const allNewMembersPromise = members.map((i) => User.findById(i, "name"));

  const allNewMembers = await Promise.all(allNewMembersPromise);

  const uniqueMembers = allNewMembers
    .filter((i) => !chat.members.includes(i._id.toString()))
    .map((i) => i._id);

  chat.members.push(...uniqueMembers);

  if (chat.members.length > 100)
    return next(new ErrorHandler("Group members limit reached", 400));

  await chat.save();

  const allUsersName = allNewMembers.map((i) => i.name).join(", ");

  emitEvent(
    req,
    ALERT,
    chat.members,
    `${allUsersName} has been added in the group`
  );

  emitEvent(req, REFETCH_CHATS, chat.members);

  return res.status(200).json({
    success: true,
    message: "Members added successfully",
  });
});

const removeMember = TryCatch(async (req, res, next) => {
  const { userId, chatId } = req.body;

  const [chat, userThatWillBeRemoved] = await Promise.all([
    Chat.findById(chatId),
    User.findById(userId, "name"),
  ]);

  if (!chat) return next(new ErrorHandler("Chat not found", 404));

  if (!chat.groupChat)
    return next(new ErrorHandler("This is not a group chat", 400));

  if (chat.creator.toString() !== req.user.toString())
    return next(new ErrorHandler("You are not allowed to add members", 403));

  if (chat.members.length <= 3)
    return next(new ErrorHandler("Group must have at least 3 members", 400));

  const allChatMembers = chat.members.map((i) => i.toString());

  chat.members = chat.members.filter(
    (member) => member.toString() !== userId.toString()
  );

  await chat.save();

  emitEvent(req, ALERT, chat.members, {
    message: `${userThatWillBeRemoved.name} has been removed from the group`,
    chatId,
  });

  emitEvent(req, REFETCH_CHATS, allChatMembers);

  return res.status(200).json({
    success: true,
    message: "Member removed successfully",
  });
});

const leaveGroup = TryCatch(async (req, res, next) => {
  const chatId = req.params.id;

  const chat = await Chat.findById(chatId);

  if (!chat) return next(new ErrorHandler("Chat not found", 404));

  if (!chat.groupChat)
    return next(new ErrorHandler("This is not a group chat", 400));

  const remainingMembers = chat.members.filter(
    (member) => member.toString() !== req.user.toString()
  );

  if (remainingMembers.length < 3)
    return next(new ErrorHandler("Group must have at least 3 members", 400));

  if (chat.creator.toString() === req.user.toString()) {
    const randomElement = Math.floor(Math.random() * remainingMembers.length);
    const newCreator = remainingMembers[randomElement];
    chat.creator = newCreator;
  }

  chat.members = remainingMembers;

  const [user] = await Promise.all([
    User.findById(req.user, "name"),
    chat.save(),
  ]);

  emitEvent(req, ALERT, chat.members, {
    chatId,
    message: `User ${user.name} has left the group`,
  });

  return res.status(200).json({
    success: true,
    message: "Leave Group Successfully",
  });
});

const sendAttachments = TryCatch(async (req, res, next) => {
  const { chatId } = req.body;

  const files = req.files || [];

  if (files.length < 1)
    return next(new ErrorHandler("Please Upload Attachments", 400));

  if (files.length > 5)
    return next(new ErrorHandler("Files Can't be more than 5", 400));

  const [chat, me] = await Promise.all([
    Chat.findById(chatId),
    User.findById(req.user, "name"),
  ]);

  if (!chat) return next(new ErrorHandler("Chat not found", 404));

  const currentUserId = req.user.toString()
  if (!chat.members.some((memberId) => memberId.toString() === currentUserId))
    return next(new ErrorHandler("You are not a member of this chat", 403))

  if (!chat.groupChat) {
    const otherMemberId = chat.members.find((memberId) => memberId.toString() !== currentUserId)
    if (otherMemberId && (await isUserBlocked(currentUserId, otherMemberId) || await isUserBlocked(otherMemberId, currentUserId)))
      return next(new ErrorHandler("This message was not sent because one of you has blocked the other", 403))
  }

  if (files.length < 1)
    return next(new ErrorHandler("Please provide attachments", 400));

  //   Upload files here
  const attachments = await uploadFilesToCloudinary(files);

  const messageForDB = {
    content: "",
    attachments,
    sender: me._id,
    chat: chatId,
  };

  const messageForRealTime = {
    ...messageForDB,
    sender: {
      _id: me._id,
      name: me.name,
    },
  };

  const message = await Message.create(messageForDB);

  emitEvent(req, NEW_MESSAGE, chat.members, {
    message: messageForRealTime,
    chatId,
  });

  emitEvent(req, NEW_MESSAGE_ALERT, chat.members, { chatId });

  return res.status(200).json({
    success: true,
    message,
  });
});

const getChatDetails = TryCatch(async (req, res, next) => {
  if (req.query.populate === "true") {
    const chat = await Chat.findById(req.params.id)
      .populate("members", "name avatar")
      .lean();

    if (!chat) return next(new ErrorHandler("Chat not found", 404));

    chat.members = chat.members.map(({ _id, name, avatar }) => ({
      _id,
      name,
      avatar: avatar.url,
    }));

    return res.status(200).json({
      success: true,
      chat,
    });
  } else {
    const chat = await Chat.findById(req.params.id);
    if (!chat) return next(new ErrorHandler("Chat not found", 404));

    return res.status(200).json({
      success: true,
      chat,
    });
  }
});

const renameGroup = TryCatch(async (req, res, next) => {
  const chatId = req.params.id;
  const { name } = req.body;

  const chat = await Chat.findById(chatId);

  if (!chat) return next(new ErrorHandler("Chat not found", 404));

  if (!chat.groupChat)
    return next(new ErrorHandler("This is not a group chat", 400));

  if (chat.creator.toString() !== req.user.toString())
    return next(
      new ErrorHandler("You are not allowed to rename the group", 403)
    );

  chat.name = name;

  await chat.save();

  emitEvent(req, REFETCH_CHATS, chat.members);

  return res.status(200).json({
    success: true,
    message: "Group renamed successfully",
  });
});

const deleteChat = TryCatch(async (req, res, next) => {
  const chatId = req.params.id;

  const chat = await Chat.findById(chatId);

  if (!chat) return next(new ErrorHandler("Chat not found", 404));

  const members = chat.members;

  if (chat.groupChat && chat.creator.toString() !== req.user.toString())
    return next(
      new ErrorHandler("You are not allowed to delete the group", 403)
    );

  if (!chat.members.some((memberId) => memberId.toString() === req.user.toString())) {
    return next(
      new ErrorHandler("You are not allowed to delete the chat", 403)
    );
  }

  //   Here we have to dete All Messages as well as attachments or files from cloudinary

  const messagesWithAttachments = await Message.find({
    chat: chatId,
    attachments: { $exists: true, $ne: [] },
  });

  const public_ids = [];

  messagesWithAttachments.forEach(({ attachments }) =>
    attachments.forEach(({ public_id }) => public_ids.push(public_id))
  );

  try {
    if (public_ids.length) await deletFilesFromCloudinary(public_ids)
  } catch (error) {
    console.error("Could not remove deleted chat attachments from storage:", error)
  }
  await Message.deleteMany({ chat: chatId })
  if (chat.groupChat) await chat.deleteOne()

  emitEvent(req, REFETCH_CHATS, members);

  return res.status(200).json({
    success: true,
    message: chat.groupChat ? "Chat deleted successfully" : "Chat history deleted successfully. You are still friends.",
  });
});

const unfriendUser = TryCatch(async (req, res, next) => {
  const chat = await Chat.findById(req.params.id);
  if (!chat) return next(new ErrorHandler("Chat not found", 404));
  if (chat.groupChat) return next(new ErrorHandler("You can only unfriend from a personal chat", 400));

  const currentUserId = req.user.toString();
  if (!chat.members.some((memberId) => memberId.toString() === currentUserId)) {
    return next(new ErrorHandler("You are not allowed to unfriend from this chat", 403));
  }

  const otherMemberId = chat.members.find((memberId) => memberId.toString() !== currentUserId);
  if (!otherMemberId) return next(new ErrorHandler("Chat member not found", 400));

  const pairChats = await Chat.find({
    groupChat: false,
    members: { $all: [currentUserId, otherMemberId] },
  }).select("_id members");
  const chatIds = pairChats.map(({ _id }) => _id);
  const pairMembers = [...new Set(pairChats.flatMap(({ members }) => members.map(String)))];

  const attachmentMessages = await Message.find({ chat: { $in: chatIds }, attachments: { $exists: true, $ne: [] } }).select("attachments");
  const publicIds = attachmentMessages.flatMap(({ attachments = [] }) => attachments.map(({ public_id }) => public_id).filter(Boolean));
  if (publicIds.length) {
    try { await deletFilesFromCloudinary(publicIds); }
    catch (error) { console.error("Could not remove unfriended chat attachments from storage:", error); }
  }

  await Promise.all([
    Message.deleteMany({ chat: { $in: chatIds } }),
    Chat.deleteMany({ _id: { $in: chatIds } }),
    Request.deleteMany({
      $or: [
        { sender: currentUserId, receiver: otherMemberId },
        { sender: otherMemberId, receiver: currentUserId },
      ],
    }),
  ]);

  if (pairMembers.length) emitEvent(req, REFETCH_CHATS, pairMembers);
  return res.status(200).json({ success: true, message: "User unfriended and chat history removed" });
});

const getMessages = TryCatch(async (req, res, next) => {
  const chatId = req.params.id;
  const { page = 1 } = req.query;

  const resultPerPage = 20;
  const skip = (page - 1) * resultPerPage;

  const chat = await Chat.findById(chatId);

  if (!chat) return next(new ErrorHandler("Chat not found", 404));

  if (!chat.members.some((memberId) => memberId.toString() === req.user.toString()))
    return next(
      new ErrorHandler("You are not allowed to access this chat", 403)
    );

  const [messages, totalMessagesCount] = await Promise.all([
    Message.find({ chat: chatId })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(resultPerPage)
      .populate("sender", "name")
      .lean(),
    Message.countDocuments({ chat: chatId }),
  ]);

  const totalPages = Math.ceil(totalMessagesCount / resultPerPage) || 0;

  return res.status(200).json({
    success: true,
    messages: messages.reverse(),
    totalPages,
  });
});

const deleteMessage = TryCatch(async (req, res, next) => {
  const { chatId, senderId, content, createdAt } = req.body || {}
  const messageId = req.params.messageId
  const isMongoId = /^[a-f\d]{24}$/i.test(messageId)
  let message = isMongoId ? await Message.findById(messageId) : null

  // Older live messages used client UUIDs instead of their MongoDB _id.
  // Resolve those using the message details sent with the delete request.
  if (!message && !isMongoId && chatId && senderId && typeof content === "string" && createdAt) {
    const accessibleChat = await Chat.findOne({ _id: chatId, members: req.user }).select("_id members")
    if (!accessibleChat) return next(new ErrorHandler("You are not allowed to delete messages in this chat", 403))
    const eventTime = new Date(createdAt)
    if (!Number.isNaN(eventTime.getTime())) {
      message = await Message.findOne({
        chat: accessibleChat._id,
        sender: senderId,
        content,
        createdAt: { $gte: new Date(eventTime.getTime() - 5000), $lte: new Date(eventTime.getTime() + 5000) },
      }).sort({ createdAt: -1 })
    }
  }
  if (!message) return next(new ErrorHandler("Message not found", 404))
  const chat = await Chat.findOne({ _id: message.chat, members: req.user }).select("members")
  if (!chat) return next(new ErrorHandler("You are not allowed to delete this message", 403))

  const publicIds = (message.attachments || []).map(({ public_id }) => public_id).filter(Boolean)
  if (publicIds.length) {
    try { await deletFilesFromCloudinary(publicIds) }
    catch (error) { console.error("Could not remove deleted message attachments from storage:", error) }
  }

  await message.deleteOne()
  emitEvent(req, "message-deleted", chat.members, { chatId: chat._id.toString(), messageId: message._id.toString(), deletedBy: req.user.toString() })
  return res.status(200).json({ success: true, message: "Message deleted" })
})




const handleBlockUser = async (userId, blockedUserId) => {
  try {
    if (userId.toString() === blockedUserId.toString()) throw new Error("You cannot block yourself")
    const [user, blockedUser] = await Promise.all([
      User.findByIdAndUpdate(userId, { $addToSet: { blockedUsers: blockedUserId } }, { new: true }),
      User.findById(blockedUserId, "name username avatar"),
    ])
    if (!user) throw new Error("User not found")
    if (!blockedUser) throw new Error("Blocked user not found")

    return {
      success: true,
      message: "User blocked successfully",
      blockedUser,
    }
  } catch (error) {
    console.error("Error blocking user:", error)
    return { success: false, message: error.message }
  }
}

const handleUnblockUser = async (userId, blockedUserId) => {
  try {
    if (!userId || !blockedUserId) {
      throw new Error("Missing userId or blockedUserId");
    }

    const user = await User.findById(userId);
    if (!user) {
      throw new Error("User not found");
    }

    user.blockedUsers = user.blockedUsers.filter((id) => {
      if (!id) {
        console.warn("Null or invalid ID found in blockedUsers:", id);
        return true; // keep it to avoid breaking the rest
      }

      return id.toString() !== blockedUserId.toString();
    });

    await user.save();

    return { success: true, message: "User unblocked successfully" };
  } catch (error) {
    console.error("Error unblocking user:", error);
    return { success: false, message: error.message };
  }
};

const getBlockedUsers = async (userId) => {
  try {
    // Find the user and populate blocked users
    const user = await User.findById(userId).populate("blockedUsers", "name email avatar")
    if (!user) {
      throw new Error("User not found")
    }

    return {
      success: true,
      blockedUsers: user.blockedUsers || [],
    }
  } catch (error) {
    console.error("Error getting blocked users:", error)
    return { success: false, message: error.message, blockedUsers: [] }
  }
}

// Check if a user is blocked
const isUserBlocked = async (userId, targetUserId) => {
  try {
    const user = await User.findById(userId)
    if (!user) return false

    return (user.blockedUsers || []).some((blockedId) => blockedId.toString() === targetUserId.toString())
  } catch (error) {
    console.error("Error checking if user is blocked:", error)
    return false
  }
}




export {
  newGroupChat,
  getMyChats,
  getMyGroups,
  addMembers,
  removeMember,
  leaveGroup,
  sendAttachments,
  getChatDetails,
  renameGroup,
  deleteChat,
  unfriendUser,
  getMessages,
  deleteMessage,
  handleBlockUser,
  handleUnblockUser,
  getBlockedUsers,
  isUserBlocked,
};
