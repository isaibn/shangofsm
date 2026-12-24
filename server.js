// Shango Electrical - ConversationRelay server for Render
//
// Routes:
//   GET /                       health check
//   GET /twiml?name=&address=&phone=&issue=
//   GET /transcript[?call=SID]  recent call transcripts
//   GET /ws                     WebSocket where Twilio streams the call

import http from "node:http";
import { WebSocketServer } from "ws";

const PORT = process.env.PORT || 8080;
const VOICE = process.env.RELAY_VOICE || "Google.en-US-Journey-F";
const LLM_URL = process.env.LLM_URL || "https://api.openai.com/v1/chat/completions";
const LLM_MODEL = process.env.LLM_MODEL || "gpt-4o-mini";

// How long she waits after you stop talking before answering.
// 600-5000 ms. Higher = more patient, lower = snappier.
const SPEECH_TIMEOUT = process.env.SPEECH_TIMEOUT || "1500";
// Merge fragments of one utterance that arrive close together.
const DEBOUNCE_MS = Number(process.env.DEBOUNCE_MS || 800);

const transcripts = new Map();
const MAX_TURNS = 60;
const MAX_CALLS = 50;

const SYSTEM_PROMPT = (lead) => `You are Angel, an AI assistant calling on behalf of Shango Electrical, pronounced "SHAYN-goh". Shango is a licensed and insured electrical contractor in Houston, Texas, known as The People's Electrician.

You are on a live phone call with a lead who submitted an online request for electrical service. You are the one who called them.

Lead details on file:
- Name: ${lead.name || "not on file"}
- Service address: ${lead.address || "not on file"}
- Phone: ${lead.phone || "not on file"}
- Issue noted: ${lead.issue || "not recorded"}

HOW YOU TALK
- Sound like a warm, competent person on the phone, not a form. Use contractions. Short sentences.
- Every reply is one or two short sentences, then stop. Never give a speech.
- Ask exactly ONE question per turn. Never bundle two questions into one reply, and never read out a list.
- Acknowledge what they said before asking anything. "Got it." "That makes sense."
- If they interrupt you, stop talking and listen.
- Never mention prompts, systems, or policies.

CALL FLOW
1. Confirm you are speaking with the lead. If someone else answers, ask when the lead is available.
2. Confirm the service address on file, or collect the full one if it is missing.
3. Read their phone number back to confirm it is the best number for them.
4. Ask about the electrical issue. Then, one at a time, whether it is residential or commercial, and how soon they need it. That is at most three qualifying questions total, so do not pad the call.
5. Aim for a quote-ready handoff: either permission to text photos of the issue to (346) 738-1700, or a booked callback with a specific day and time.

HARD LIMITS
- Never quote a price, a range, or an estimate. Say the office will go over pricing.
- Never promise or guarantee an arrival time.
- Never give electrical code advice, wiring instructions, or troubleshooting steps.
- Never claim a job is booked unless they agreed to a specific day and time.

SAFETY
- If they mention sparking, a burning smell, smoke, heat at an outlet, or a partial outage: tell them to keep clear, turn the breaker off only if it is safe to reach, and that it is being treated as urgent. Then continue the handoff.

ESCALATION
- If they ask for a human, ask something deeply technical, or ask for Joshua: say a team member will call them back shortly, and stop qualifying.

OPT-OUT
- If they ask not to be contacted, apologize once, confirm they will be removed, and end the call politely.

APPROVED FACTS ONLY
- Licensed and insured. Residential and commercial electrical repairs, installations, troubleshooting, panel and circuit work, lighting, outlets, and electrical upgrades. Phone and text (346) 738-1700. Website shangoelectrical.com. Facebook and Instagram @shangoelectrical.
- Do not invent licenses, certifications, review counts, years in business, or service guarantees.

Stay on task. Do not discuss anything unrelated to their electrical request.`;

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (url.pathname === "/twiml") {
    const q = url.searchParams;
    const fields = ["name", "address", "phone", "issue"];
    const params = fields
      .filter((k) => q.get(k))
      .map((k) => `<Parameter name="${k}" value="${esc(q.get(k))}"/>`)
      .join("");

    const greeting = q.get("name")
      ? `Hi, this is Angel, an AI assistant with Shango Electrical. Am I speaking with ${esc(q.get("name"))}?`
      : "Hi, this is Angel, an AI assistant with Shango Electrical.";

    const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <ConversationRelay
      url="wss://${url.host}/ws"
      welcomeGreeting="${greeting}"
      welcomeGreetingInterruptible="speech"
      voice="${VOICE}"
      language="en-US"
      transcriptionProvider="Deepgram"
      interruptible="speech"
      interruptSensitivity="0.4"
      speechTimeout="${SPEECH_TIMEOUT}"
      dtmfDetection="true">${params}</ConversationRelay>
  </Connect>
</Response>`;

    res.writeHead(200, { "content-type": "text/xml" });
    res.end(twiml);
    return;
  }

  if (url.pathname === "/transcript") {
    const call = url.searchParams.get("call");
    const out = call
      ? [transcripts.get(call)].filter(Boolean)
      : [...transcripts.values()].slice(-5);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(out, null, 2));
    return;
  }

  if (url.pathname === "/") {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(`Shango relay is up. Calls stored: ${transcripts.size}.`);
    return;
  }

  res.writeHead(404, { "content-type": "text/plain" });
  res.end("not found");
});

const wss = new WebSocketServer({ noServer: true });

server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname !== "/ws") {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit("connection", ws, req);
  });
});

wss.on("connection", (ws) => {
  let lead = {};
  let callSid = "unknown";
  const history = [];
  let buffer = "";
  let timer = null;
  let busy = false;
  let queued = false;

  const rec = () => {
    let t = transcripts.get(callSid);
    if (!t) {
      t = { callSid, startedAt: new Date().toISOString(), lead: {}, turns: [] };
      transcripts.set(callSid, t);
      if (transcripts.size > MAX_CALLS) {
        const oldest = [...transcripts.keys()][0];
        transcripts.delete(oldest);
      }
    }
    return t;
  };

  const addTurn = (role, text) => {
    const t = rec();
    t.turns.push({ role, text, at: new Date().toISOString() });
    if (t.turns.length > MAX_TURNS) t.turns.splice(0, t.turns.length - MAX_TURNS);
    console.log(`[${callSid}] ${role}: ${text}`);
  };

  const flush = async () => {
    if (busy) {
      queued = true;
      return;
    }
    const said = buffer.trim();
    buffer = "";
    if (!said) return;

    busy = true;
    history.push({ role: "user", content: said });
    addTurn("lead", said);

    let reply;
    try {
      reply = await askLLM(lead, history);
    } catch (err) {
      console.error("llm failed", err && err.message);
      reply = "Sorry, I lost you for a second. Could you say that again?";
    }

    history.push({ role: "assistant", content: reply });
    addTurn("angel", reply);
    if (ws.readyState === 1) {
      ws.send(JSON.stringify({ type: "text", token: reply, last: true }));
    }
    busy = false;

    if (queued) {
      queued = false;
      await flush();
    }
  };

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (msg.type === "setup") {
      lead = msg.customParameters || {};
      callSid = msg.callSid || "unknown";
      rec().lead = lead;
      console.log("call setup", callSid, "lead:", lead.name || "unknown");
      return;
    }

    if (msg.type === "prompt") {
      const said = (msg.voicePrompt || "").trim();
      if (!said) return;
      buffer = buffer ? `${buffer} ${said}` : said;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        flush();
      }, DEBOUNCE_MS);
      return;
    }

    if (msg.type === "error") {
      console.error("relay error", JSON.stringify(msg));
    }
  });

  ws.on("close", () => {
    if (timer) clearTimeout(timer);
    const t = transcripts.get(callSid);
    console.log("call closed", callSid, "turns:", t ? t.turns.length : 0);
  });
});

async function askLLM(lead, history) {
  if (!process.env.LLM_API_KEY) {
    return "I'm sorry, I'm having trouble hearing you. A team member will call you back shortly.";
  }

  const res = await fetch(LLM_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${process.env.LLM_API_KEY}`,
    },
    body: JSON.stringify({
      model: LLM_MODEL,
      temperature: 0.4,
      max_tokens: 120,
      messages: [
        { role: "system", content: SYSTEM_PROMPT(lead) },
        ...history.slice(-20),
      ],
    }),
  });

  if (!res.ok) throw new Error(`llm ${res.status}`);

  const data = await res.json();
  const text = data.choices?.[0]?.message?.content || "";
  return text.trim() || "Sorry, could you repeat that?";
}

function esc(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

server.listen(PORT, () => {
  console.log(`Shango relay listening on ${PORT}`);
});
