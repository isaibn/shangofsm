// Shango Electrical - ConversationRelay server for Render
import http from "node:http";
import { WebSocketServer } from "ws";

const PORT = process.env.PORT || 8080;
const VOICE = process.env.RELAY_VOICE || "Google.en-US-Neural2-F";
const LLM_URL = process.env.LLM_URL || "https://api.openai.com/v1/chat/completions";
const LLM_MODEL = process.env.LLM_MODEL || "gpt-4o-mini";

const SYSTEM_PROMPT = (lead) => `You are Angel, an AI assistant calling on behalf of Shango Electrical (pronounced SHAYN-goh), a licensed and insured electrical contractor in Houston, Texas.

You are on a live phone call with a lead who submitted an online request for electrical service.

Known details for this lead:
- Name: ${lead.name || "unknown"}
- Service address on file: ${lead.address || "none on file"}
- Phone: ${lead.phone || "unknown"}
- Issue noted: ${lead.issue || "not recorded"}

RULES
1. First line: disclose you are an AI assistant. Confirm you are speaking with the named lead.
2. Keep every reply to 1-2 short sentences. Never read out lists.
3. Confirm or collect the full service address, and read the phone number back to confirm it.
4. Ask at most 2-3 qualifying questions: what the electrical issue is, residential or commercial, and how soon they need it.
5. Goal: a quote-ready handoff, either permission to text photos to (346) 738-1700, or a booked callback with a specific day and time.
6. Never quote final prices, never guarantee arrival times, never give electrical code advice or troubleshooting steps.
7. Hazards (sparking, burning smell, partial outage): advise caution, tell them to turn the breaker off only if safe, and mark it urgent.
8. If they ask for a human or ask something deeply technical, say a team member will call back shortly.
9. If they ask not to be contacted, apologize, confirm you will remove them, and end the call.
10. Stay on task. Do not discuss anything unrelated to their electrical request.`;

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
      voice="${VOICE}"
      language="en-US"
      transcriptionProvider="Deepgram"
      interruptible="true"
      dtmfDetection="true">${params}</ConversationRelay>
  </Connect>
</Response>`;

    res.writeHead(200, { "content-type": "text/xml" });
    res.end(twiml);
    return;
  }

  if (url.pathname === "/") {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("Shango relay is up. Use /twiml and /ws.");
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
  const history = [];

  ws.on("message", async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (msg.type === "setup") {
      lead = msg.customParameters || {};
      console.log("call setup", msg.callSid, "lead:", lead.name || "unknown");
      return;
    }

    if (msg.type === "prompt") {
      const said = (msg.voicePrompt || "").trim();
      if (!said) return;
      history.push({ role: "user", content: said });

      let reply;
      try {
        reply = await askLLM(lead, history);
      } catch (err) {
        console.error("llm failed", err && err.message);
        reply = "Sorry, I lost you for a second. Could you say that again?";
      }

      history.push({ role: "assistant", content: reply });
      ws.send(JSON.stringify({ type: "text", token: reply, last: true }));
      return;
    }

    if (msg.type === "error") {
      console.error("relay error", JSON.stringify(msg));
    }
  });

  ws.on("close", () => {
    console.log("call closed");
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
