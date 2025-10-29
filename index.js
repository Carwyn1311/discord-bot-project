// index.js
require('dotenv').config();

const {
  Client,
  GatewayIntentBits,
  Partials,
  ChannelType,
} = require('discord.js');
const cron = require('node-cron');

// ---------- Discord Client (bật intents tương ứng trong Developer Portal) ----------
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,   // cần bật Server Members Intent (portal)
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent  // cần bật Message Content Intent (portal)
  ],
  partials: [Partials.Channel],       // cho phép tạo/nhận DM channel
});

// ---------- Google Sheets (Service Account) ----------
const { google } = require('googleapis');
const gAuth = new google.auth.GoogleAuth({
  keyFile: 'credentials.json', // Service Account key JSON
  scopes: ['https://www.googleapis.com/auth/spreadsheets'],
});
const sheetsApi = google.sheets('v4');

// Báo cáo hằng ngày -> Sheet (A: user, B: ISO time, C: report)
async function appendReportToSheet(userTag, reportContent) {
  try {
    const auth = await gAuth.getClient();
    await sheetsApi.spreadsheets.values.append({
      auth,
      spreadsheetId: process.env.REPORT_SHEET_ID, // TODO: đặt trong .env
      range: 'Sheet1!A:C',
      valueInputOption: 'RAW',
      requestBody: { values: [[userTag, new Date().toISOString(), reportContent]] },
    });
    console.log('Report appended.');
  } catch (err) {
    console.error('Sheets append report error:', err.message);
  }
}

// Lưu kết quả điểm danh (A: user, B: ISO time, C: ONLINE/OFFLINE)
async function appendAttendanceResult(userTag, isOnline) {
  try {
    const auth = await gAuth.getClient();
    await sheetsApi.spreadsheets.values.append({
      auth,
      spreadsheetId: process.env.ATTENDANCE_SHEET_ID, // TODO
      range: 'Sheet1!A:C',
      valueInputOption: 'RAW',
      requestBody: { values: [[userTag, new Date().toISOString(), isOnline ? 'ONLINE' : 'OFFLINE']] },
    });
  } catch (err) {
    console.error('Sheets append attendance error:', err.message);
  }
}

// Lưu log hội thoại AI (A: user, B: question, C: answer, D: ISO time)
async function appendChatLogToSheet(userTag, question, answer) {
  if (!process.env.CHATLOG_SHEET_ID) return; // tuỳ chọn
  try {
    const auth = await gAuth.getClient();
    await sheetsApi.spreadsheets.values.append({
      auth,
      spreadsheetId: process.env.CHATLOG_SHEET_ID, // optional
      range: 'Sheet1!A:D',
      valueInputOption: 'RAW',
      requestBody: { values: [[userTag, question, answer, new Date().toISOString()]] },
    });
  } catch (err) {
    console.error('Sheets append chatlog error:', err.message);
  }
}

// Đọc ngân hàng câu hỏi từ Sheet "Questions" (A: question, B: answer)
async function loadQuestionsFromSheet() {
  const auth = await gAuth.getClient();
  const res = await sheetsApi.spreadsheets.values.get({
    auth,
    spreadsheetId: process.env.QUIZ_SHEET_ID, // TODO
    range: 'Questions!A:B',
  });
  const rows = res.data.values || [];
  return rows.slice(1).map((r) => ({
    question: r[0],
    answer: (r[1] || '').toLowerCase().trim(),
  }));
}

// ---------- OpenAI (Chat) ----------
const OpenAI = require('openai');
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

// ---------- Ready ----------
client.once('ready', async () => {
  console.log(`Bot đã đăng nhập: ${client.user.tag}`);
});

// ---------- Welcome & Auto-role ----------
client.on('guildMemberAdd', async (member) => {
  try {
    const welcomeChannelName = process.env.WELCOME_CHANNEL || 'general';
    const ch = member.guild.channels.cache.find((c) => c.name === welcomeChannelName);
    if (ch) {
      await ch.send(`Chào mừng ${member} đã tham gia server! 🎉 Hãy giới thiệu bản thân nhé.`);
    }

    const roleId = process.env.DEFAULT_ROLE_ID; // ID role mặc định
    if (roleId) {
      const role = member.guild.roles.cache.get(roleId);
      if (role) await member.roles.add(role);
    }
  } catch (e) {
    console.error('Welcome/auto-role error:', e.message);
  }
});

// ---------- Một handler messageCreate duy nhất ----------
client.on('messageCreate', async (message) => {
  if (message.author.bot) return;

  // 1) Ping test
  if (message.content === 'ping') {
    await message.reply('Pong!');
    return;
  }

  // 2) Báo cáo công việc: !baocao <nội dung> (chạy trong guild)
  if (message.inGuild() && message.content.startsWith('!baocao ')) {
    const report = message.content.slice('!baocao '.length).trim();
    if (report) {
      await appendReportToSheet(message.author.tag, report);
      await message.reply('✅ Đã nhận báo cáo công việc của bạn.');
    } else {
      await message.reply('Vui lòng nhập nội dung: `!baocao <nội dung>`');
    }
    return;
  }

  // 3) Chọn role: !role <tên hoặc ID> (chỉ trong guild; DM không có guild)
  if (message.inGuild() && message.content.startsWith('!role ')) {
    const query = message.content.slice('!role '.length).trim().toLowerCase();
    if (!query) return;

    // Ưu tiên tìm theo ID rồi đến theo tên
    let role = message.guild.roles.cache.get(query);
    if (!role) role = message.guild.roles.cache.find((r) => r.name.toLowerCase() === query);

    if (!role) {
      await message.reply('❌ Role không tồn tại. Vui lòng kiểm tra lại.');
      return;
    }

    try {
      await message.member.roles.add(role);
      await message.reply(`✅ Bạn đã được gán role **${role.name}**.`);
    } catch (e) {
      console.error('Assign role error:', e.message);
      await message.reply('❌ Bot không gán được role (kiểm tra quyền & thứ tự role).');
    }
    return;
  }

  // 4) Nhắc khi mention user theo dõi (tuỳ chọn)
  const WATCHED_USER_ID = process.env.WATCHED_USER_ID; // ID người cần được nhắc
  if (message.inGuild() && WATCHED_USER_ID && message.mentions.users.has(WATCHED_USER_ID)) {
    try {
      const member = await message.guild.members.fetch(WATCHED_USER_ID).catch(() => null);
      if (member) {
        await member.send(
          `🔔 **Thông báo:** ${message.author.tag} đã nhắc đến bạn trong #${message.channel.name}: "${message.content}"`
        );
      }
    } catch (e) {
      console.error('Notify mention error:', e.message);
    }
  }

  // 5) AI chat khi @bot
  if (message.mentions.users.has(client.user.id)) {
    const userQuestion = message.content.replace(/<@!?(\d+)>/, '').trim();
    if (!userQuestion) return;
    try {
      const prompt =
        'Hãy đóng vai một trợ lý ảo hài hước và thân thiện, phản hồi như người thật bằng tiếng Việt, dùng emoji hoặc GIF khi phù hợp.';
      const completion = await openai.chat.completions.create({
        model: 'gpt-3.5-turbo',
        messages: [
          { role: 'system', content: prompt },
          { role: 'user', content: userQuestion },
        ],
      });
      const botReply =
        completion.choices?.[0]?.message?.content || 'Mình đang suy nghĩ, đợi chút nha!';
      await message.reply(botReply);
      await appendChatLogToSheet(message.author.tag, userQuestion, botReply); // optional
    } catch (err) {
      console.error('OpenAI error:', err.message);
      await message.reply('Xin lỗi, mình đang gặp sự cố và chưa trả lời được câu này.');
    }
  }
});

// ---------- Quiz / Check online ----------
async function conductCheck() {
  try {
    const guild = await client.guilds.fetch(process.env.GUILD_ID); // ID server
    await guild.members.fetch(); // đảm bảo cache members

    const roleId = process.env.CHECK_ROLE_ID; // chỉ kiểm tra role này (tuỳ chọn)
    const members = guild.members.cache.filter(
      (m) => !m.user.bot && (!roleId || m.roles.cache.has(roleId))
    );

    const questions = await loadQuestionsFromSheet();
    if (!questions.length) return;
    const random = questions[Math.floor(Math.random() * questions.length)];
    const { question, answer } = random;

    for (const [, member] of members) {
      try {
        const dm = member.dmChannel || (await member.createDM());
        await dm.send(`❓ **Kiểm tra nhanh:** ${question}\n(Hãy trả lời đúng trong vòng 15 phút)`);
        let answeredCorrect = false;

        const collector = dm.createMessageCollector({
          filter: (m) => !m.author.bot,
          time: 15 * 60 * 1000,
        });

        collector.on('collect', async (m) => {
          if (m.content.toLowerCase().trim() === answer) {
            answeredCorrect = true;
            await dm.send('✅ Chính xác! Bạn đang online và tập trung.');
            collector.stop('answered');
          } else {
            await dm.send('❌ Chưa đúng. Hãy thử lại nếu còn thời gian.');
          }
        });

        collector.on('end', async () => {
          await appendAttendanceResult(member.user.tag, answeredCorrect);
          if (!answeredCorrect) {
            await dm.send('⏰ Hết thời gian. Bạn bị đánh dấu OFFLINE.');
          }
        });
      } catch (e) {
        console.error(`DM ${member.user.tag} failed:`, e.message);
      }
    }
  } catch (e) {
    console.error('conductCheck error:', e.message);
  }
}

// ----- Lịch chạy: 09:00 Thứ 2–Thứ 6 -----
cron.schedule('0 9 * * 1-5', conductCheck); // minute=0, hour=9, any day, any month, Mon-Fri
// (Tuỳ chọn) thêm nhịp định kỳ, ví dụ mỗi 2 giờ:
setInterval(conductCheck, 2 * 60 * 60 * 1000);

// ---------- Login ----------
client.login(process.env.BOT_TOKEN);
