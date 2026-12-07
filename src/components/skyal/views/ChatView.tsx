"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { type ViewId } from "../data";
import { Coord, Heading } from "../primitives";
import { Logo } from "../Logo";
import { Send, Trash2, AlertCircle, Paperclip, X, ArrowRight, Loader2, Plus } from "lucide-react";
import type { ChatSpecs, ChatAttachment, ChatQuote } from "@/lib/chat";
import { CHAT_IMAGE_MAX, CHAT_IMAGE_MAX_BYTES, CHAT_IMAGE_TYPES } from "@/lib/chat";
import { buildChatSpecs } from "@/lib/chat-prefill";
import { apiFetch } from "@/lib/api";

interface Msg {
  id: string;
  who: "support" | "customer";
  text: string;
  time: string;
  error?: boolean;
  image?: string;
  images?: string[];
  quote?: ChatQuote & { renderOrderNow?: boolean };
  custom?: { description: string; material?: string; quantity: number; sla?: string };
}

const SUGGESTIONS = [
  "What services do you offer?",
  "How much for 3 full bubas?",
  "How long does an order take?",
  "Quote for 200 leather tags",
  "What materials can you cut?",
  "I need signage, how much?",
];

const WELCOME =
  "Hi! I'm the Skyal assistant. I can help with quotes, order tracking, materials and turnaround times. What are you cutting?";

const API_URL = "/api/chat";

function now() {
  return new Date().toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
}

/**
 * Lightweight markdown renderer — handles **bold**, *italic*, `code`,
 * newlines, and https:// links without external dependencies.
 */
function renderMarkdown(text: string): React.ReactNode[] {
  if (!text) return [];
  const parts: React.ReactNode[] = [];
  const lines = text.split('\n');
  lines.forEach((line, li) => {
    if (li > 0) parts.push(<br key={`br-${li}`} />);
    const tokens = line.split(/(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`|https?:\/\/\S+)/g);
    tokens.forEach((tok, ti) => {
      if (!tok) return;
      if (tok.startsWith('**') && tok.endsWith('**')) parts.push(<strong key={`${li}-${ti}`}>{tok.slice(2, -2)}</strong>);
      else if (tok.startsWith('*') && tok.endsWith('*')) parts.push(<em key={`${li}-${ti}`}>{tok.slice(1, -1)}</em>);
      else if (tok.startsWith('`') && tok.endsWith('`')) parts.push(<code key={`${li}-${ti}`} className="font-mono text-[0.9em] bg-hairline/30 px-1">{tok.slice(1, -1)}</code>);
      else if (/^https?:\/\//.test(tok)) parts.push(<a key={`${li}-${ti}`} href={tok} target="_blank" rel="noopener noreferrer" className="text-laser underline hover:no-underline">{tok}</a>);
      else parts.push(<span key={`${li}-${ti}`}>{tok}</span>);
    });
  });
  return parts;
}

export default function ChatView({
  onNavigate,
  onOrderWithQuote,
  onOrderCustom,
}: {
  onNavigate: (v: ViewId) => void;
  /** Engine-priced catalog job → hand off the [SPECS] to the order form. */
  onOrderWithQuote?: (handoff: { specs: ChatSpecs; context?: string; attachments?: ChatAttachment[] }) => void;
  /** No catalog match → hand off a custom job (custom mode in the order form). */
  onOrderCustom?: (handoff: { specs: ChatSpecs; context?: string; attachments?: ChatAttachment[] }) => void;
}) {
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [pendingImages, setPendingImages] = useState<ChatAttachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const lastAttachmentsRef = useRef<ChatAttachment[]>([]);
  const [sessionId, setSessionId] = useState<string | undefined>();
  const [showSuggestions, setShowSuggestions] = useState(true);
  const [openQuotes, setOpenQuotes] = useState<Array<{ id: string; quoteNumber: string; totalAmount: number; expiresAt?: string | null }> | undefined>(undefined);
  const scrollRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  // Last customer query — passed to the order form so the customer's own
  // words (what they want, what they agreed to pay) reach the order notes.
  const lastUserQueryRef = useRef<string>("");

  useEffect(() => { setMsgs([{ id: "w", who: "support", text: WELCOME, time: now() }]); }, []);

  const customerTurns = msgs.filter((m) => m.who === "customer").length;
  useEffect(() => {
    if (customerTurns > 0) setShowSuggestions(false);
  }, [customerTurns]);
  useEffect(() => { scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" }); }, [msgs, busy]);

  const send = useCallback(async (text: string) => {
    const clean = text.trim();
    const attachments = pendingImages;
    if ((!clean && attachments.length === 0) || busy || uploading) return;
    lastUserQueryRef.current = clean || "(image attached)";
    if (attachments.length > 0) {
      lastAttachmentsRef.current = attachments.map(({ dataUrl: _dataUrl, ...rest }) => rest);
    }
    const userMsg: Msg = {
      id: `u-${Date.now()}`,
      who: "customer",
      text: clean || "(image attached)",
      time: now(),
      images: attachments.map((a) => a.dataUrl).filter((x): x is string => !!x),
    };
    const newMsgs = [...msgs, userMsg];
    setMsgs(newMsgs); setInput(""); setPendingImages([]); setAttachmentError(null); setBusy(true);

    try {
      const history = msgs.filter(m => !m.error && m.id !== "w").map(m => ({ role: m.who === "support" ? "assistant" : "user", content: m.text }));
      const attachmentNote = attachments.length
        ? `\n\n[Customer attached ${attachments.length} reference image${attachments.length > 1 ? "s" : ""}: ${attachments.map((a) => a.url).join(" ")}]`
        : "";
      const payload: Record<string, unknown> = {
        message: `${clean || "Please review the attached reference image(s)."}${attachmentNote}`,
        brand: "skyal",
        mode: "live",
        history,
      };
      if (sessionId) payload.sessionId = sessionId;
      if (attachments.length > 0) {
        if (attachments[0].dataUrl) payload.image_base64 = attachments[0].dataUrl;
        payload.attachments = attachments.map(({ dataUrl: _dataUrl, ...rest }) => rest);
      }
      // Attach the customer's phone (if known) so admin chat sessions link to the customer
      try {
        const stored = localStorage.getItem("skyal_customer");
        if (stored) {
          const parsed = JSON.parse(stored);
          if (parsed?.phone) payload.customerPhone = parsed.phone;
        }
      } catch { /* ignore storage errors */ }

      // Client-side safety timeout: the server retries internally for up to
      // ~60s, so give the fetch a generous 90s cap before giving up locally.
      const res = await fetch(API_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(90_000),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        const err: any = new Error(errData?.message || errData?.error || `Chat failed (${res.status})`);
        err.status = res.status;
        throw err;
      }
      const data = await res.json();
      if (data.sessionId) setSessionId(data.sessionId);
      const replyText = data.assistant_text || data.reply || "(no response)";
      const quote = data.quote ? { ...data.quote, renderOrderNow: data.render_order_now } : undefined;
      const custom = data.custom ? { description: data.custom.description, material: data.custom.material, quantity: data.custom.quantity, sla: data.custom.sla } : undefined;

      setMsgs(prev => [...prev, { id: `s-${Date.now()}`, who: "support", text: replyText, time: now(), quote, custom }]);
      if (data.openQuotes?.length) setOpenQuotes(data.openQuotes);
    } catch (err: any) {
      const status = err?.status;
      const timedOut =
        err?.name === 'TimeoutError' ||
        err?.name === 'AbortError' ||
        /timed out|aborted|taking longer than usual/i.test(err?.message || '');
      const text =
        status === 504 || status === 503 || status === 429
          ? "The assistant is taking a bit longer than usual right now. Please try again in a moment."
          : timedOut
            ? "The assistant is taking too long to respond. Please try again."
            : (err.message || "Connection dropped. Try again.");
      setMsgs(prev => [...prev, { id: `e-${Date.now()}`, who: "support", text, time: now(), error: true }]);
    } finally { setBusy(false); }
  }, [busy, msgs, pendingImages, sessionId, uploading]);

  const clear = () => {
    setMsgs([{ id: "w2", who: "support", text: WELCOME, time: now() }]);
    setInput("");
    setPendingImages([]);
    setAttachmentError(null);
    lastAttachmentsRef.current = [];
    setSessionId(undefined);
  };

  const readDataUrl = (file: File) => new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
    reader.readAsDataURL(file);
  });

  const uploadFiles = async (files: File[]) => {
    if (files.length === 0) return;
    setAttachmentError(null);
    if (pendingImages.length + files.length > CHAT_IMAGE_MAX) {
      setAttachmentError(`You can attach up to ${CHAT_IMAGE_MAX} images.`);
      return;
    }
    setUploading(true);
    const next = [...pendingImages];
    try {
      for (const file of files) {
        if (!(CHAT_IMAGE_TYPES as readonly string[]).includes(file.type)) {
          setAttachmentError(`${file.name}: only PNG, JPEG or WebP images are allowed.`);
          continue;
        }
        if (file.size > CHAT_IMAGE_MAX_BYTES) {
          setAttachmentError(`${file.name}: exceeds the ${CHAT_IMAGE_MAX_BYTES / 1024 / 1024}MB limit.`);
          continue;
        }
        try {
          const dataUrl = await readDataUrl(file);
          const uploaded = await apiFetch<{ url?: string; publicId?: string }>("/api/upload", {
            method: "POST",
            body: JSON.stringify({ file: dataUrl, folder: "skyal-designs" }),
          });
          if (!uploaded?.url) throw new Error("no URL returned");
          next.push({ url: uploaded.url, publicId: uploaded.publicId, name: file.name, dataUrl });
        } catch {
          setAttachmentError(`${file.name}: upload failed. Please try again.`);
        }
      }
      setPendingImages(next);
    } finally {
      setUploading(false);
    }
  };

  const onFiles = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    e.target.value = "";
    await uploadFiles(files);
  };

  return (
    <div className="max-w-[860px] mx-auto px-4 sm:px-6 lg:px-10 py-12 lg:py-20">
      <Coord>AI CUSTOMER SUPPORT</Coord>
      <Heading className="text-4xl sm:text-5xl lg:text-6xl mt-4">
        We&apos;re here to help
      </Heading>
      <p className="text-base text-thread mt-6 max-w-[460px] leading-relaxed">
        Chat with the Skyal assistant about quotes, materials, tracking and
        more. Powered by a real LLM — available 24/7.
      </p>

      <div className="mt-8 bg-vellum border border-hairline">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-hairline">
          <div className="flex items-center gap-3 min-w-0">
            <Logo className="text-xl -mb-0.5" />
            <span className="font-mono text-[10px] uppercase tracking-[0.16em] px-1.5 py-0.5 bg-ink text-bone">
              AI
            </span>
            <span className="text-xs text-laser flex items-center gap-1.5 min-w-0">
              <span className="w-1.5 h-1.5 bg-laser rounded-full animate-laser-pulse" />
              <span className="truncate">online · quotes prices, tracks orders</span>
            </span>
          </div>
          <button
            onClick={clear}
            className="inline-flex items-center gap-1.5 text-xs text-thread hover:text-ink transition-colors shrink-0"
          >
            <Plus className="w-3.5 h-3.5" /> <span className="hidden sm:inline">New Chat</span>
          </button>
        </div>

        {/* Messages */}
        <div ref={scrollRef} className="min-h-[380px] max-h-[560px] overflow-y-auto p-5 space-y-4 bg-bone">
          {msgs.map((m) => (
            <div key={m.id} className={`flex gap-3 ${m.who === "customer" ? "flex-row-reverse" : ""}`}>
              <div
                className={`w-8 h-8 shrink-0 flex items-center justify-center text-[11px] font-bold ${
                  m.who === "support" ? "bg-laser text-white" : "bg-ink text-bone"
                }`}
              >
                {m.who === "support" ? "S" : "You"}
              </div>
              <div className={`max-w-[78%] ${m.who === "customer" ? "text-right" : ""}`}>
                {m.images && m.images.length > 0 && m.images.map((src, i) => (
                  <img key={`${m.id}-img-${i}`} src={src} alt="attachment" className={`mb-1.5 max-w-[200px] border border-hairline ${m.who === "customer" ? "ml-auto" : ""}`} />
                ))}
                <div
                  className={`inline-block px-4 py-2.5 text-sm leading-relaxed text-left ${
                    m.error
                      ? "bg-oxblood/10 text-oxblood border border-oxblood/30"
                      : m.who === "support"
                        ? "bg-vellum text-ink border border-hairline"
                        : "bg-ink text-bone"
                  }`}
                >
                  {renderMarkdown(m.text)}
                  {m.quote && (
                  <div className="mt-2 border border-laser/30 bg-laser/5 p-3">
                    <div className="text-xs font-mono text-laser mb-1">Confirmed Price</div>
                    <div className="text-sm font-bold text-ink">
                      ₦{m.quote.price.toLocaleString("en-NG")}
                    </div>
                    {m.quote.summary && (
                      <div className="text-xs text-thread mt-1">{m.quote.summary}</div>
                    )}
                    {m.quote.renderOrderNow && (
                      <button
                        onClick={() => {
                          // Everything the assistant already knows, options
                          // and the pickup time included — they used to be dropped
                          // here, so the form opened empty.
                          const specs: ChatSpecs = buildChatSpecs(
                            (m.quote || {}) as unknown as Record<string, unknown>,
                          );
                          if (onOrderWithQuote) onOrderWithQuote({ specs, context: lastUserQueryRef.current, attachments: lastAttachmentsRef.current });
                          else onNavigate("order");
                        }}
                        className="mt-2 inline-flex items-center gap-1 text-xs bg-laser text-white px-3 py-1.5 hover:bg-ink transition-colors"
                      >
                        Order Now <ArrowRight className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                )}
                {m.custom && !m.quote && (
                  <div className="mt-2 border border-laser/30 bg-laser/5 p-3">
                    <div className="text-xs font-mono text-laser mb-1">Custom job — pricing confirmed shortly</div>
                    {m.custom.description && (
                      <div className="text-xs text-ink mt-1">{m.custom.description}</div>
                    )}
                    <button
                      onClick={() => {
                        const specs: ChatSpecs = {
                          service_type: null,
                          custom_description: m.custom!.description,
                          material: m.custom!.material,
                          quantity: m.custom!.quantity > 0 ? m.custom!.quantity : 1,
                          sla: m.custom!.sla === "Express" ? "Express" : undefined,
                        };
                        if (onOrderCustom) onOrderCustom({ specs, context: lastUserQueryRef.current, attachments: lastAttachmentsRef.current });
                        else onNavigate("order");
                      }}
                      className="mt-2 inline-flex items-center gap-1 text-xs bg-laser text-white px-3 py-1.5 hover:bg-ink transition-colors"
                    >
                      Place Custom Order <ArrowRight className="w-3 h-3" />
                    </button>
                  </div>
                )}
                </div>
                <div className={`text-[10px] text-thread mt-1 font-mono ${m.who === "customer" ? "text-right" : ""}`}>
                  {m.time}
                </div>
              </div>
            </div>
          ))}

          {busy && (
            <div className="flex gap-3">
              <div className="w-8 h-8 shrink-0 bg-laser flex items-center justify-center text-[11px] font-bold text-white">S</div>
              <div className="bg-vellum border border-hairline px-4 py-3 flex items-center gap-1.5">
                {[0, 150, 300].map((d) => (
                  <span
                    key={d}
                    className="w-1.5 h-1.5 bg-thread rounded-full animate-bounce"
                    style={{ animationDelay: `${d}ms` }}
                  />
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Starter questions — the full list until the customer sends a
            message, then a small toggle so the chips cannot be clicked
            mid-conversation by accident. */}
        {customerTurns === 0 || showSuggestions ? (
          <div className="px-5 pt-3 pb-2 border-t border-hairline flex flex-wrap gap-2">
            {SUGGESTIONS.map((s) => (
              <button
                key={s}
                onClick={() => send(s)}
                disabled={busy}
                className="text-xs text-thread border border-hairline bg-bone px-3 py-1.5 hover:border-laser hover:text-ink transition-colors disabled:opacity-40"
              >
                {s}
              </button>
            ))}
            {customerTurns > 0 && (
              <button
                type="button"
                onClick={() => setShowSuggestions(false)}
                className="text-xs text-thread/70 px-2 py-1.5 hover:text-ink transition-colors"
              >
                Hide
              </button>
            )}
          </div>
        ) : (
          <div className="px-5 pt-2 border-t border-hairline">
            <button
              type="button"
              onClick={() => setShowSuggestions(true)}
              data-testid="chat-suggestions-toggle"
              className="text-[11px] text-thread border border-hairline px-2.5 py-1 hover:border-laser hover:text-ink transition-colors"
            >
              Starter questions
            </button>
          </div>
        )}

        {/* Pending image attachments */}
        {pendingImages.length > 0 && (
          <div className="px-5 pt-2 flex flex-wrap gap-2">
            {pendingImages.map((img, i) => (
              <div key={`${img.url}-${i}`} className="inline-flex items-center gap-2 border border-hairline bg-bone p-1.5 pr-3">
                <img src={img.dataUrl || img.url} alt={img.name} className="w-10 h-10 object-cover" />
                <span className="max-w-[120px] truncate text-xs text-thread">{img.name}</span>
                <button onClick={() => setPendingImages((prev) => prev.filter((_, j) => j !== i))} className="text-thread hover:text-ink" aria-label={`Remove ${img.name}`}>
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}
        {attachmentError && (
          <div className="px-5 pt-2 text-xs text-[#DC2626]">{attachmentError}</div>
        )}

        {/* Input */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            send(input);
          }}
          onDragOver={(e) => {
            e.preventDefault();
            setDragActive(true);
          }}
          onDragLeave={() => setDragActive(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragActive(false);
            void uploadFiles(Array.from(e.dataTransfer.files));
          }}
          className={`flex items-center gap-2 px-5 py-3.5 border-t transition-colors ${
            dragActive ? 'border-laser bg-vellum' : 'border-hairline'
          }`}
        >
          <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp" multiple onChange={onFiles} className="hidden" />
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            disabled={busy || uploading}
            aria-label="Attach reference images"
            title={`Attach up to ${CHAT_IMAGE_MAX} images (5MB each, PNG/JPEG/WebP)`}
            className="w-9 h-9 flex items-center justify-center text-thread hover:text-ink transition-colors disabled:opacity-40"
          >
            <Paperclip className="w-4 h-4" />
          </button>
          <input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="Type your message… (or drop images)"
            className="flex-1 bg-transparent border-0 text-ink text-sm py-2 px-0 focus:outline-none placeholder:text-thread/50"
          />
          <button
            type="submit"
            disabled={busy || uploading || (!input.trim() && pendingImages.length === 0)}
            className="inline-flex items-center gap-2 bg-ink text-bone text-sm font-medium px-4 py-2.5 hover:bg-laser hover:text-white transition-colors disabled:opacity-30"
          >
            {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
            <span className="hidden sm:inline">{busy ? "Sending" : "Send"}</span>
          </button>
        </form>
      </div>

      {/* Saved quotes banner — returning customer with OPEN quote snapshots */}
      {openQuotes && openQuotes.length > 0 && (
        <div className="mt-4 bg-vellum border border-laser/30 p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <Coord>YOUR SAVED QUOTE{openQuotes.length > 1 ? "S" : ""}</Coord>
              <div className="flex flex-wrap gap-x-5 gap-y-1 mt-2">
                {openQuotes.slice(0, 3).map((q) => (
                  <div key={q.id} className="flex items-baseline gap-2">
                    <span className="font-display font-semibold text-lg text-ink tnum">
                      ₦{q.totalAmount.toLocaleString("en-NG")}
                    </span>
                    <span className="font-mono text-[10px] uppercase tracking-[0.12em] text-thread">
                      {q.quoteNumber}
                    </span>
                  </div>
                ))}
              </div>
            </div>
            <button
              onClick={() => onNavigate("dashboard")}
              className="inline-flex items-center gap-1.5 text-xs font-medium bg-ink text-bone px-4 py-2.5 hover:bg-laser hover:text-white transition-colors shrink-0"
            >
              Review &amp; pay <ArrowRight className="w-3 h-3" />
            </button>
          </div>
        </div>
      )}

      {/* Info cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-6">
        <div className="bg-vellum border border-hairline p-5">
          <Coord>OPERATING HOURS</Coord>
          <p className="text-sm text-thread mt-3 leading-relaxed">
            06:00–22:00 WAT · quotes within 4 hours during the window.
          </p>
        </div>
        <div className="bg-vellum border border-hairline p-5">
          <Coord>OTHER WAYS TO REACH US</Coord>
          <p className="text-sm text-thread mt-3 leading-relaxed">
            sales@skyallaser.com · 0803 500 3068
          </p>
        </div>
      </div>
    </div>
  );
}
