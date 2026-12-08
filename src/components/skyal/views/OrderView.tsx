"use client";

import { apiFetch, ApiError } from "@/lib/api";
import { noteList } from "@/lib/quote-notes";
import { categoryLabel, groupServices, setCategoryLabels } from "@/lib/service-groups";
import { useEffect, useMemo, useState, useRef } from "react";
import { formatNaira, type ViewId } from "../data";
import { Coord, Heading } from "../primitives";
import { ArrowLeft, ArrowRight, Check, Upload, Loader2, CheckCircle2, AlertCircle } from "lucide-react";
import { ServiceImageCarousel } from "@/components/skyal/ServiceImageCarousel";
import { CustomRequestDialog } from "@/components/skyal/CustomRequestDialog";
import { toast } from 'sonner';
import { buildChatOrderNotes } from "@/lib/chat-order";
import type { ChatSpecs, Availability } from "@/lib/chat";
import {
  buildOrderPayload,
  buildQuotePayload,
  type OrderItemPayloadArgs,
  formatPickupISO,
  isValidNigerianPhone,
  isValidPickupISO,
  missingRequiredOptionFields,
  summarizeOptionErrors,
  validateOptionValues,
  pickupTierPct,
  type OptionField,
  paymentEmailFor,
} from "@/lib/order";
import { AvailabilityLine } from "../AvailabilityLine";
import { AddressPicker } from "./AddressPicker";
import { DesignFileThumbs } from "../DesignFilePreview";
import { OptionFieldsBlock, RequiredOptionsHint } from "../OptionFieldsBlock";
import { PickupDateTimePicker } from "../PickupDateTimePicker";
import {
  type BusinessCalendar,
  DEFAULT_BUSINESS_CALENDAR,
  getBusinessCalendar,
} from "@/lib/business-calendar";
import { usePreviewFonts } from "@/lib/preview-fonts";
import { chatOptionSelection } from "@/lib/chat-prefill";


/* ── Upload limits (shared by the file picker and the submit path) ── */
/** One configured product set aside to be ordered together with others. */
interface ExtraItem {
  /** Catalog path. Empty when this line is a described custom job instead. */
  serviceType: string;
  /**
   * Custom-job path for THIS line: the server runs the price rules on it
   * ("cut my jeans" → fabric_custom). A job with no rule is refused by name —
   * an unpriced job cannot join an order that is paid immediately.
   */
  customSpec?: { description: string; material?: string; dimensions?: string; complexity: string };
  /** What the customer reads in the basket and on the review step. */
  serviceLabel: string;
  /** What the customer calls this piece — "Cake 1". Lines sharing one are one cake. */
  groupLabel?: string;
  quantity: number;
  selectedVariant: string;
  selectedOptions: Record<string, string>;
  /** Still base64 — uploaded per line at submit, so an abandoned basket does
   *  not leave orphaned files in Cloudinary. */
  files: { name: string; data: string }[];
}

/** One set-aside line as the API expects it. */
function extraItemToLine(item: ExtraItem): OrderItemPayloadArgs {
  return {
    ...(item.groupLabel?.trim() ? { groupLabel: item.groupLabel.trim() } : {}),
    ...(item.serviceType ? { serviceType: item.serviceType } : {}),
    ...(item.customSpec ? { customSpec: item.customSpec } : {}),
    quantity: item.quantity,
    ...(item.serviceType && item.selectedVariant ? { selectedVariant: item.selectedVariant } : {}),
    ...(item.serviceType && Object.keys(item.selectedOptions).length > 0
      ? { selectedOptions: item.selectedOptions }
      : {}),
  };
}

const MAX_FILES = 5;
const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB each
const MAX_TOTAL_SIZE = 25 * 1024 * 1024; // 25MB total

/* ── Real admin API types (mirror the admin /api/services response) ── */
interface Service {
  id: string;
  type: string;
  label: string;
  description: string;
  /** Optional product photo shown on the service picker. */
  imageUrl?: string | null;
  /** Gallery photos; overrides imageUrl when present. */
  images?: string[];
  category: string;
  basePriceNaira: number;
  unit: string;
  minPriceNaira: number;
  customerSupplied: boolean;
  standardLeadTime: string;
  expressLeadTime: string | null;
  allowExpress: boolean;
  expressSurchargePct: number;
  /** Legacy flat variant list (may be empty). */
  options?: string[];
  /** Structured option fields (Django-style). */
  optionFields?: OptionField[] | null;
}

interface QuoteBreakdown {
  serviceLabel?: string;
  basePrice?: number;
  subtotal?: number;
  expressSurcharge?: number;
  /** The engine's explanation of the price. */
  notes?: string[] | string;
  addOnsTotal?: number;
  discount?: number;
  deliveryFee?: number;
  finalPriceNaira?: number;
  sla?: string;
  leadTime?: string;
  [k: string]: unknown;
}

interface QuoteResponse {
  quoteNaira: number;
  breakdown?: QuoteBreakdown;
  availability?: Availability | null;
  quoteId?: string;
  quoteNumber?: string;
  quoteExpiresAt?: string | null;
}

/** Minimal order shape returned by POST /api/orders (and quote accept). */
interface CreatedOrder {
  orderNumber: string;
  serviceLabel?: string;
  serviceType?: string;
  quantity?: number;
  totalAmount: number;
  sla?: string;
  state: string;
  customerEmail?: string;
}

/* ── Saved address (for the delivery-step picker) ── */
interface SavedAddress {
  id: string;
  label: string;
  recipientName?: string | null;
  phone?: string | null;
  address: string;
  city?: string | null;
  state?: string | null;
  landmark?: string | null;
  isDefault: boolean;
}

function fullSavedAddress(a: SavedAddress): string {
  return [a.address, a.city, a.state, a.landmark].filter(Boolean).join(", ");
}

const STEPS = [
  { n: "01", label: "Service" },
  { n: "02", label: "Details" },
  { n: "03", label: "Pickup" },
  { n: "04", label: "Delivery" },
  { n: "05", label: "Customer" },
  { n: "06", label: "Review" },
] as const;

const DELIVERY_OPTIONS = [
  { id: "pickup", label: "Studio pickup", detail: "Wempco Rd, Ogba — Ikeja", cost: 0, apiMethod: "PICKUP" },
  { id: "lagos", label: "Lagos delivery", detail: "Within 24 hrs, mainland & island", cost: 3500, apiMethod: "LOCAL_DELIVERY" },
  { id: "waybill", label: "Nationwide waybill", detail: "2–5 days via GIG / RedStar", cost: 8000, apiMethod: "NATIONWIDE_WAYBILL" },
];

const SLA_OPTIONS = [
  { id: "Standard" as const, label: "Standard", detail: "~72 hrs" },
  { id: "Express" as const, label: "Express", detail: "~48 hrs" },
];

/** Handoff from the chat assistant (or calculator) — SPECS-based, no [QUOTE]. */
interface ChatHandoff {
  specs?: ChatSpecs;
  custom?: boolean;
  context?: string;
  attachments?: { url: string; publicId?: string; name: string }[];
}

export default function OrderView({
  onNavigate,
  chatHandoff,
}: {
  onNavigate: (v: ViewId) => void;
  chatHandoff?: ChatHandoff | null;
}) {
  const [step, setStep] = useState(0);
  const [services, setServices] = useState<Service[]>([]);
  const [servicesLoading, setServicesLoading] = useState(true);
  const [servicesError, setServicesError] = useState<string | null>(null);
  const [serviceSearch, setServiceSearch] = useState("");
  const filteredServices = useMemo(() => {
    const q = serviceSearch.trim().toLowerCase();
    if (!q) return services;
    return services.filter((s) =>
      `${s.label} ${s.description} ${s.category} ${s.type}`.toLowerCase().includes(q),
    );
  }, [services, serviceSearch]);
  const [serviceType, setServiceType] = useState<string>("");
  const [qty, setQty] = useState(1);
  const [sla, setSla] = useState<"Standard" | "Express">("Standard");
  // Required by the backend: ISO string, future working day within the
  // configured hours (default 08:00–17:00) Lagos.
  const [requestedPickupTime, setRequestedPickupTime] = useState("");
  // Configurable business calendar (open/close + observed public holidays).
  const [cal, setCal] = useState<BusinessCalendar>(DEFAULT_BUSINESS_CALENDAR);
  useEffect(() => {
    let live = true;
    getBusinessCalendar().then((c) => {
      if (live) setCal(c);
    });
    return () => {
      live = false;
    };
  }, []);
  // Service options: structured `optionFields` (key → string value) win over
  // the legacy flat `options` dropdown — never send both for one service.
  const [selectedOptions, setSelectedOptions] = useState<Record<string, string>>({});
  const [selectedVariant, setSelectedVariant] = useState("");
  const [delivery, setDelivery] = useState("pickup");
  const [address, setAddress] = useState("");
  // Live mirror of `address` for effects that run once on mount (so an async
  // saved-address fetch never overwrites an address set by another effect).
  const addressRef = useRef(address);
  // Sync in an effect, not during render: writing a ref while rendering is a
  // React-compiler violation (a concurrent render can be thrown away, leaving
  // the ref holding a value that never committed). Declared here so it runs
  // before the effects below that read it.
  useEffect(() => {
    addressRef.current = address;
  }, [address]);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [referral, setReferral] = useState("");
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [notes, setNotes] = useState("");
  const [uploadFiles, setUploadFiles] = useState<{ name: string; data: string }[]>([]);
  const [dragActive, setDragActive] = useState(false);
  const [preloadedFiles, setPreloadedFiles] = useState<{ url: string; publicId?: string; name: string }[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [chatPrefillApplied, setChatPrefillApplied] = useState(false);

  // Custom job mode ("Something else" / chat handoff with no catalog match):
  // describe the job, we price it via rules or confirm pricing quickly.
  const [customMode, setCustomMode] = useState(false);
  const [customRequestOpen, setCustomRequestOpen] = useState(false);
  /**
   * Products already added to THIS order.
   *
   * The owner's case: "this person wanted Ercos logo, wanted Letter K logo
   * (4 pieces), wanted Technology Limited logo … it's supposed to be with the
   * same order." Without this, buying three things meant three orders, three
   * payments and three express fees. Each entry keeps its OWN quantity, options
   * and files; pickup, delivery and contact details stay order-level.
   */
  const [extraItems, setExtraItems] = useState<ExtraItem[]>([]);
  /**
   * What the customer calls the line being configured. Only meaningful once the
   * order has more than one line — a lone line is already one piece.
   */
  const [currentGroupLabel, setCurrentGroupLabel] = useState("");
  const [customDescription, setCustomDescription] = useState("");
  const [customMaterial, setCustomMaterial] = useState("");
  const [customDimensions, setCustomDimensions] = useState("");

  // Order created successfully — drives the success screen (QUOTING orders
  // skip payment until the team confirms the price).
  const [createdOrder, setCreatedOrder] = useState<CreatedOrder | null>(null);
  const [paymentError, setPaymentError] = useState<string | null>(null);

  // Prefill from chat specs: EXACT service_type mapping (no fuzzy matching —
  // the AI's service_type is authoritative), custom mode when the job has no
  // catalog match, then jump to the Details step so the customer only
  // reviews, doesn't re-enter everything.
  useEffect(() => {
    if (chatPrefillApplied || !chatHandoff || servicesLoading || services.length === 0) return;
    const specs = chatHandoff.specs;
    const context = chatHandoff.context || null;
    // Reference images uploaded in the chat travel with the handoff. They are
    // already on Cloudinary, so the form only has to include their URLs.
    if (chatHandoff.attachments?.length) {
      setPreloadedFiles(
        chatHandoff.attachments.slice(0, MAX_FILES).map((a) => ({
          url: a.url,
          publicId: a.publicId,
          name: a.name,
        })),
      );
    }

    if (chatHandoff.custom || !specs?.service_type) {
      // Custom job (from chat with no catalog match, or calculator link)
      setCustomMode(true);
      setCustomDescription(specs?.custom_description || "");
      setCustomMaterial(specs?.material || "");
      setCustomDimensions("");
      if (specs && specs.quantity > 0) setQty(specs.quantity);
      if (specs?.sla === "Express") setSla("Express");
      const notesText = buildChatOrderNotes(specs, context);
      if (notesText) setNotes(notesText);
    } else {
      // Catalog job — exact match only
      const match = services.find((s) => s.type === specs.service_type);
      if (match) {
        setServiceType(match.type);
        if (specs.quantity > 0) setQty(specs.quantity);
        if (specs.sla === "Express") setSla("Express");
        // The options the customer answered in chat, including a font — a
        // required font cannot be picked on the chat screen, so without this the
        // order was blocked until they found the picker themselves.
        const carried = chatOptionSelection(specs, match);
        if (carried.selectedOptions) setSelectedOptions(carried.selectedOptions);
        if (carried.selectedVariant) setSelectedVariant(carried.selectedVariant);
        if (specs.delivery === "LOCAL_DELIVERY") {
          setDelivery("lagos");
          if (specs.delivery_address) setAddress(specs.delivery_address);
        }
        const notesText = buildChatOrderNotes(specs, context);
        if (notesText) setNotes(notesText);
      }
    }
    // A pickup time the chat assistant extracted is carried through (validated
    // against the same backend rules the picker enforces).
    if (specs?.requested_pickup_time && isValidPickupISO(specs.requested_pickup_time, Date.now(), cal)) {
      setRequestedPickupTime(specs.requested_pickup_time);
    }
    setStep(1);
    setChatPrefillApplied(true);
  }, [chatHandoff, services, servicesLoading, chatPrefillApplied]);
  const [paymentProcessing, setPaymentProcessing] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [quote, setQuote] = useState<QuoteResponse | null>(null);
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [savedAddresses, setSavedAddresses] = useState<SavedAddress[]>([]);

  /* ── Prefill from localStorage (if the customer is signed in) ── */
  useEffect(() => {
    let custPhone = "";
    try {
      const raw = localStorage.getItem("skyal_customer");
      if (raw) {
        const c = JSON.parse(raw);
        if (c?.name) setName(c.name);
        if (c?.phone) {
          setPhone(c.phone);
          custPhone = c.phone;
        }
        if (c?.email) setEmail(c.email);
      }
    } catch {
      // ignore
    }
    /* ── Saved-address picker: fetch addresses when logged in ── */
    if (!custPhone) return;
    (async () => {
      try {
        const payload = await apiFetch<{ addresses?: SavedAddress[] }>(
          `/api/saved-addresses?phone=${encodeURIComponent(custPhone)}`,
        );
        {
          const list = payload?.addresses || [];
          setSavedAddresses(list);
          // Auto-fill the delivery address with the default (or most recent) saved
          // address — the customer shouldn't re-type what they've saved before.
          if (list.length > 0 && !addressRef.current.trim()) {
            const preferred = list.find((a: SavedAddress) => a.isDefault) || list[0];
            if (preferred) {
              setAddress(
                [preferred.address, preferred.city, preferred.state, preferred.landmark]
                  .filter(Boolean)
                  .join(", "),
              );
            }
          }
        }
      } catch {
        // swallow — picker just stays empty
      }
    })();
  }, []);

  /* ── Reorder prefill: when arriving from the dashboard with a stashed
       serviceType + quantity, apply them and skip straight to the
       Details step so the customer can review and submit quickly. ── */
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem("skyal_reorder");
      if (!raw) return;
      sessionStorage.removeItem("skyal_reorder");
      const pre = JSON.parse(raw);
      if (pre?.serviceType) {
        setServiceType(pre.serviceType);
      }
      if (typeof pre?.quantity === "number" && pre.quantity > 0) {
        setQty(pre.quantity);
      }
      // Jump straight to the Details step (index 1) — the quote will
      // auto-recalculate once serviceType + qty are set.
      setStep(1);
    } catch {
      // ignore
    }
  }, []);

  /* ── Check for pending payment after returning from Paystack ── */
  useEffect(() => {
    let cancelled = false;
    
    // Check URL query parameters first (e.g., ?reference=... from Paystack redirect)
    const params = new URLSearchParams(window.location.search);
    const reference = params.get('reference');
    const orderNum = params.get('order');
    
    if (reference) {
      // Verify payment directly from URL param
      apiFetch<{ verified?: boolean }>("/api/payment/verify", {
        method: "POST",
        body: JSON.stringify({ reference }),
      })
      .then(data => {
        if (!cancelled && data?.verified) {
          const displayOrder = orderNum || 'unknown';
          toast('Payment Confirmed!', {
            icon: '✅',
            description: `Your order #${displayOrder} has been paid successfully.`,
          });
          // Clean up query params without re-rendering
          const url = new URL(window.location.href);
          url.searchParams.delete('reference');
          url.searchParams.delete('order');
          window.history.replaceState({}, document.title, url.toString());
        }
      })
      .catch(err => {
        console.error('Payment verification error:', err);
      });
    }
    
    // Also check sessionStorage for pending payments (from return via "Return to Merchant")
    const paymentKey = 'skyal_pending_payment';
    const pendingPayment = sessionStorage.getItem(paymentKey);
    
    if (pendingPayment) {
      const { orderNumber: pn, reference: pref } = JSON.parse(pendingPayment);
      
      // Verify payment with admin API
      apiFetch<{ verified?: boolean }>("/api/payment/verify", {
        method: "POST",
        body: JSON.stringify({ reference: pref }),
      })
      .then(data => {
        if (!cancelled && data?.verified) {
          // Payment successful - clear pending marker and show toast
          sessionStorage.removeItem(paymentKey);
          toast('Payment Confirmed!', {
            icon: '✅',
            description: `Order #${pn} has been paid successfully.`,
          });
        } else if (!cancelled) {
          // Payment failed or not verified yet - maybe try again later
          console.log('Payment verification failed or not completed');
        }
      })
      .catch(err => {
        console.error('Payment verification error:', err);
        if (!cancelled) {
          sessionStorage.removeItem(paymentKey);
          toast('Payment Error', {
            icon: '⚠️',
            description: 'Failed to verify payment. Please check your order.',
          });
        }
      });
    }

    return () => {
      cancelled = true;
    };
  }, []);

  /* ── Fetch real services from the admin API on mount ── */
  useEffect(() => {
    let cancelled = false;
    (async () => {
      setServicesLoading(true);
      try {
        const [data] = await Promise.all([
          apiFetch<Service[]>(`/api/services?brand=SKYAL`, { cache: 'default' }),
          // Adopt the owner's category names before the list renders — the
          // same source the admin edits in Settings → Service categories.
          apiFetch<{ labels: Record<string, string> }>('/api/service-categories', { cache: 'default' })
            .then((r) => setCategoryLabels(r?.labels))
            .catch(() => {}),
        ]);
        if (cancelled) return;
        setServices(Array.isArray(data) ? data : []);
        setServicesError(null);
      } catch (err) {
        if (!cancelled) {
          setServicesError((err as ApiError)?.message || "Could not load services.");
          setServices([]);
        }
      } finally {
        if (!cancelled) setServicesLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const service = services.find((s) => s.type === serviceType);
  const delivOption = DELIVERY_OPTIONS.find((d) => d.id === delivery);

  /* ── Live quote — debounced refetch whenever price inputs change ── */
  useEffect(() => {
    if (!serviceType || !service || step < 1) return;
    let cancelled = false;
    // CANCEL the previous request, do not merely ignore its answer. The
    // `cancelled` flag already stopped a stale price being applied, but every
    // superseded request still stayed in flight — so a customer adjusting the
    // quantity left a queue of quote calls racing (~1s each against the remote
    // database) and the sidebar stuck on "Calculating…".
    const controller = new AbortController();
    setQuoteLoading(true);
    setQuoteError(null);
    const t = setTimeout(async () => {
      try {
        // The engine rejects quotes without a valid pickup time
        // (REQUESTED_PICKUP_REQUIRED) — hold the quote until the customer has
        // picked one, so the sidebar never flashes that error mid-flow.
        if (!requestedPickupTime || !isValidPickupISO(requestedPickupTime, Date.now(), cal)) {
          if (!cancelled) {
            setQuote(null);
            setQuoteLoading(false);
          }
          return;
        }
        // Include the customer phone (when known) so the admin persists a
        // price SNAPSHOT — the "same price when they come back" guarantee.
        let custPhone: string | undefined;
        try {
          const raw = localStorage.getItem("skyal_customer");
          if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed?.phone) custPhone = parsed.phone;
          }
        } catch { /* ignore storage errors */ }
        const data = await apiFetch<Record<string, unknown>>(`/api/services/quote`, {
          method: "POST",
          signal: controller.signal,
          body: JSON.stringify(
            buildQuotePayload({
              serviceType,
              quantity: qty,
              sla,
              requestedPickupTime,
              deliveryMethod: delivOption?.apiMethod,
              referralCode: referral || undefined,
              // Send the address so the server verifies it (Mapbox geocoding)
              // and prices delivery exactly instead of a hardcoded fee.
              deliveryAddress:
                delivery !== "pickup" && address.trim().length >= 5
                  ? address.trim()
                  : undefined,
              customerPhone: custPhone,
              selectedVariant: selectedVariant || undefined,
              selectedOptions:
                Object.keys(selectedOptions).length > 0 ? selectedOptions : undefined,
              // The set-aside products are part of the order being priced. Quoting
              // only the line being typed would show a total the customer is not
              // going to pay — express is charged once for the WHOLE order.
              ...(extraItems.length > 0
                ? {
                    items: [
                      ...extraItems.map(extraItemToLine),
                      ...((customMode && customDescription.trim()) || serviceType
                        ? [
                            customMode
                              ? {
                                  ...(currentGroupLabel.trim()
                                    ? { groupLabel: currentGroupLabel.trim() }
                                    : {}),
                                  customSpec: {
                                    description: customDescription.trim(),
                                    material: customMaterial.trim() || undefined,
                                    dimensions: customDimensions.trim() || undefined,
                                    complexity: "simple",
                                  },
                                  quantity: qty,
                                }
                              : {
                                  ...(currentGroupLabel.trim()
                                    ? { groupLabel: currentGroupLabel.trim() }
                                    : {}),
                                  serviceType,
                                  quantity: qty,
                                  selectedVariant: selectedVariant || undefined,
                                  selectedOptions:
                                    Object.keys(selectedOptions).length > 0
                                      ? selectedOptions
                                      : undefined,
                                },
                          ]
                        : []),
                    ],
                  }
                : {}),
            }),
          ),
        });
        if (cancelled) return;
        setQuote(data as never);
        setQuoteError(null);
      } catch (err) {
        // An abort is us replacing this request, not a failure worth showing.
        if (!cancelled && !controller.signal.aborted) {
          setQuote(null);
          // The engine's message is the useful part ("Pickup must be a working
          // day", "Delivery address could not be verified") — show it.
          setQuoteError((err as ApiError)?.message || null);
        }
      } finally {
        if (!cancelled && !controller.signal.aborted) setQuoteLoading(false);
      }
    }, 350);
    return () => {
      cancelled = true;
      controller.abort();
      clearTimeout(t);
    };
  }, [serviceType, qty, sla, delivery, referral, service, step, delivOption, address, requestedPickupTime, selectedVariant, selectedOptions, extraItems]);

  /* ── Group services by category for the picker ──
       Ordered in ONE place (see service-groups.ts) so this list and the
       calculator's dropdown can never disagree: categories alphabetical,
       services alphabetical within each. The API's own order put "Full Buba"
       above "Bottom of Wrapper" and mixed the categories together. */
  const servicesByCategory = useMemo(
    () => groupServices(filteredServices).map((g) => [g.category, g.services] as [string, Service[]]),
    [filteredServices],
  );

  /* ── Fallback estimate (used when the quote API hasn't replied yet).
       Mirrors the engine's tiered express ladder from the pickup time — the
       legacy flat `expressSurchargePct` is no longer the pricing rule. ── */
  const fallbackTierPct = requestedPickupTime ? pickupTierPct(requestedPickupTime, Date.now(), cal) : 0;
  const fallbackEstimate = useMemo(() => {
    if (!service && extraItems.length === 0) return 0;
    const heldBase = extraItems.reduce((sum, item) => {
      const svc = services.find((x) => x.type === item.serviceType);
      return sum + (svc ? svc.basePriceNaira * item.quantity : 0);
    }, 0);
    const base = (service ? service.basePriceNaira * qty : 0) + heldBase;
    // Express is charged once for the WHOLE order, so the tier applies to the
    // summed base rather than to one line.
    return Math.round(base * (1 + fallbackTierPct) + (delivOption?.cost ?? 0));
  }, [service, qty, extraItems, services, fallbackTierPct, delivOption]);

  const quoteTotal = quote?.quoteNaira ?? fallbackEstimate;
  const deliveryFee = quote?.breakdown?.deliveryFee ?? delivOption?.cost ?? 0;
  const expressSurcharge = quote?.breakdown?.expressSurcharge ?? 0;
  const baseSubtotal =
    quote?.breakdown?.subtotal ?? (service ? service.basePriceNaira * qty : 0);

  const requiredOptionLabels = service?.optionFields
    ? missingRequiredOptionFields(service.optionFields, selectedOptions)
    : [];
  // Full contract (required + bounds + length + still-a-listed-choice), so the
  // step cannot advance into a payload the backend will reject.
  const optionValidation = validateOptionValues(service?.optionFields, selectedOptions);

  // Preview stylesheet only when this service actually offers fonts.
  usePreviewFonts((service?.optionFields ?? []).some((f) => f.type === "font"));
  const pickupValid = !!requestedPickupTime && isValidPickupISO(requestedPickupTime, Date.now(), cal);
  const phoneValid = isValidNigerianPhone(phone);

  /** What the customer sees for the line being configured. */
  const currentItemLabel = customMode ? customDescription.trim() : service?.label ?? "";

  const canNext =
    (step === 0 && (customMode || !!serviceType)) ||
    (step === 1 &&
      (customMode
        ? qty > 0 && !!customDescription.trim()
        : qty > 0 && optionValidation.valid)) ||
    (step === 2 && pickupValid) ||
    (step === 3 && (delivery === "pickup" || address.trim().length > 4)) ||
    (step === 4 && !!name.trim() && phoneValid) ||
    step === 5;

  /**
   * Upload one line's files and return the order-payload fields for them.
   *
   * Best-effort by design (a failed upload must not lose the sale), and a clean
   * extraction because a grouped order uploads per LINE — three logos are three
   * files, and the single-order columns never had room for that.
   */
  const addSelectedFiles = (selectedFiles: File[]) => {
    // Picker cancelled / drop contained no files — keep the current selection.
    if (selectedFiles.length === 0) return;
    const okFiles = selectedFiles.filter((f) => f.size <= MAX_FILE_SIZE);
    const skipped = selectedFiles.length - okFiles.length;
    if (skipped > 0) {
      alert(`${skipped} file${skipped > 1 ? 's' : ''} skipped — max 10MB each.`);
    }
    if (okFiles.length === 0) return;
    if (uploadFiles.length + okFiles.length > MAX_FILES) {
      alert(`Maximum ${MAX_FILES} files allowed. Remove some before adding more.`);
      return;
    }
    const pending = okFiles.length;
    let loaded = 0;
    const newFiles: { name: string; data: string }[] = [];
    for (const file of okFiles) {
      const reader = new FileReader();
      reader.onload = () => {
        newFiles.push({ name: file.name, data: reader.result as string });
        loaded++;
        if (loaded === pending) {
          setUploadFiles((prev) => [...prev, ...newFiles]);
        }
      };
      reader.readAsDataURL(file);
    }
  };

  const uploadFilesFor = async (
    list: { name: string; data: string }[],
    folder: string,
  ): Promise<{ designFileUrl?: string; designFilePublicId?: string }> => {
    const uploaded: { url: string; publicId: string; name: string }[] = [];
    for (const file of list) {
      if (file.data.length > MAX_FILE_SIZE) continue;
      try {
        const uploadData = await apiFetch<{ url?: string; publicId?: string }>('/api/upload', {
          method: 'POST',
          body: JSON.stringify({ file: file.data, folder }),
        });
        if (uploadData?.url) {
          uploaded.push({ url: uploadData.url, publicId: uploadData.publicId || '', name: file.name });
        }
      } catch {
        // Individual file upload failure is non-blocking.
      }
    }
    if (uploaded.length === 0) return {};
    return {
      designFileUrl: JSON.stringify(uploaded.map((f) => ({ url: f.url, publicId: f.publicId, name: f.name }))),
      designFilePublicId: uploaded.map((f) => f.publicId).filter(Boolean).join(',') || undefined,
    };
  };

  /** Move the product currently being configured into the order, and clear the
   *  product fields so the next one can be configured. Customer details, the
   *  pickup time and delivery stay put — they belong to the ORDER. */
  const addCurrentItemToOrder = () => {
    const isCustom = customMode && customDescription.trim().length > 0;
    if (!isCustom && !serviceType) return;
    setExtraItems((prev) => [
      ...prev,
      isCustom
        ? {
            serviceType: "",
            customSpec: {
              description: customDescription.trim(),
              material: customMaterial.trim() || undefined,
              dimensions: customDimensions.trim() || undefined,
              complexity: "simple",
            },
            serviceLabel: customDescription.trim() || "Custom job",
            quantity: qty,
            selectedVariant: "",
            selectedOptions: {},
            files: uploadFiles,
          }
        : {
            serviceType,
            serviceLabel: service?.label ?? serviceType,
            quantity: qty,
            selectedVariant,
            selectedOptions,
            files: uploadFiles,
          },
    ]);
    setServiceType("");
    setQty(1);
    setSelectedVariant("");
    setSelectedOptions({});
    setUploadFiles([]);
    if (isCustom) {
      setCustomMode(false);
      setCustomDescription("");
      setCustomMaterial("");
      setCustomDimensions("");
    }
    // Back to the SERVICE list, so the customer picks the next product. Without
    // this they were left on the details step with no service selected — the
    // form looked broken and there was no way forward but Back.
    setStep(0);
  };

  const removeExtraItem = (index: number) => {
    setExtraItems((prev) => prev.filter((_, i) => i !== index));
  };

  const submit = async () => {
    setSubmitting(true);
    setSubmitError(null);
    try {
      // Defence in depth: the wizard's step gate should make this unreachable,
      // but a rejected option is a 400 the customer cannot act on.
      if (!optionValidation.valid) {
        setSubmitError(summarizeOptionErrors(optionValidation.errors) ?? "Please complete the options.");
        setSubmitting(false);
        return;
      }
      // Step 0: Upload design files to Cloudinary if present (best-effort, non-blocking)
      // Max 5 files, 10MB each, 25MB total (limits hoisted to module scope)
      const uploadedFiles: { url: string; publicId: string; name: string }[] = preloadedFiles.map((f) => ({
        url: f.url,
        publicId: f.publicId || '',
        name: f.name,
      }));
      const uploadErrors: string[] = [];

      // Validate limits before upload
      if (preloadedFiles.length + uploadFiles.length > MAX_FILES) {
        setSubmitError(`Maximum ${MAX_FILES} files allowed. You selected ${preloadedFiles.length + uploadFiles.length}.`);
        setSubmitting(false);
        return;
      }
      const totalSize = uploadFiles.reduce((sum, f) => sum + f.data.length, 0);
      if (totalSize > MAX_TOTAL_SIZE) {
        setSubmitError(`Total file size (${(totalSize / 1024 / 1024).toFixed(1)}MB) exceeds the 25MB limit.`);
        setSubmitting(false);
        return;
      }

      for (const file of uploadFiles) {
        if (file.data.length > MAX_FILE_SIZE) {
          uploadErrors.push(`${file.name}: exceeds 10MB limit`);
          continue;
        }
        try {
          const uploadData = await apiFetch<{ url?: string; publicId?: string }>('/api/upload', {
            method: 'POST',
            body: JSON.stringify({ file: file.data, folder: 'skyal-designs' }),
          });
          if (uploadData?.url) {
            uploadedFiles.push({
              url: uploadData.url,
              publicId: uploadData.publicId || '',
              name: file.name,
            });
          }
        } catch {
          // Individual file upload failure is non-blocking
        }
      }

      // A grouped order uploads PER LINE: each product keeps its own artwork,
      // so the third logo's file is not lost behind the first.
      const grouped = extraItems.length > 0;
      const groupedItems = grouped
        ? await Promise.all(
            extraItems.map(async (item) => ({
              ...extraItemToLine(item),
              ...(await uploadFilesFor(item.files, 'skyal-designs')),
            })),
          )
        : null;

      // Build designFileUrl as JSON array (backward compatible with single URL)
      const designFileUrl = uploadedFiles.length > 0
        ? JSON.stringify(uploadedFiles.map(f => ({ url: f.url, publicId: f.publicId, name: f.name })))
        : undefined;
      const designFilePublicId = uploadedFiles.length > 0
        ? uploadedFiles.map(f => f.publicId).filter(Boolean).join(',') || undefined
        : undefined;

      // Step 1: Create the order — catalog path sends serviceType; custom mode
      // sends customSpec and the ADMIN runs the rule lookup (jeans → fabric_custom
      // ₦20k, wood → engraving_wood; truly novel jobs land in QUOTING).
      //
      // `customerEmail` is sent verbatim (empty string when the customer left
      // it blank — the backend currently requires the key). If the backend
      // ever rejects empty emails, surface that error so the backend can be
      // relaxed rather than fabricating an address.
      const payload = buildOrderPayload({
        quantity: qty,
        sla,
        customerName: name.trim(),
        customerPhone: phone.trim(),
        customerEmail: email.trim(),
        requestedPickupTime,
        deliveryMethod: delivOption?.apiMethod,
        deliveryAddress: delivery !== "pickup" ? address.trim() : undefined,
        referralCode: referral.trim() || undefined,
        designFileUrl,
        designFilePublicId,
        // Customer notes contain ONLY the notes — design file names travel in
        // designFileUrl and the referral code travels as referralCode.
        customerNotes: notes.trim() || undefined,
        ...(grouped
          ? {
              // The current product becomes the LAST line — the earlier ones were
              // already set aside, and the customer's order of adding is kept.
              items: [
                ...groupedItems!,
                {
                  ...(customMode
                    ? {
                        customSpec: {
                          description: customDescription.trim(),
                          material: customMaterial.trim() || undefined,
                          dimensions: customDimensions.trim() || undefined,
                          complexity: "simple",
                        },
                      }
                    : {
                        serviceType,
                        selectedVariant: selectedVariant || undefined,
                        selectedOptions:
                          Object.keys(selectedOptions).length > 0 ? selectedOptions : undefined,
                      }),
                  quantity: qty,
                  ...(currentGroupLabel.trim() ? { groupLabel: currentGroupLabel.trim() } : {}),
                  ...(designFileUrl ? { designFileUrl, designFilePublicId } : {}),
                },
              ],
            }
          : customMode
            ? {
                customSpec: {
                  description: customDescription.trim(),
                  material: customMaterial.trim() || undefined,
                  dimensions: customDimensions.trim() || undefined,
                  complexity: 'simple',
                },
              }
            : {
                serviceType,
                selectedVariant: selectedVariant || undefined,
                selectedOptions:
                  Object.keys(selectedOptions).length > 0 ? selectedOptions : undefined,
              }),
      });

      const order = await apiFetch<CreatedOrder>(`/api/orders`, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      const orderNumber = order.orderNumber || "";

      // Step 2: Success screen. Provisional QUOTING orders (unpriced custom
      // jobs) skip payment until the team confirms the price — the customer
      // pays from the dashboard.
      setCreatedOrder(order);
      if (order.state !== "QUOTING") {
        await startPayment(order);
      }
    } catch (error) {
      console.error(error);
      setSubmitError('An unexpected error occurred. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  /** Initialize Paystack payment and redirect to checkout. */
  const startPayment = async (order: CreatedOrder) => {
    setPaymentError(null);
    setPaymentProcessing(true);
    try {
      // Safely compute the app origin to avoid duplicate path segments in callbackUrl
      const appOrigin = (() => {
        const base = process.env.NEXT_PUBLIC_APP_URL || 'https://skyalproj.vercel.app';
        try {
          const url = new URL(base);
          return `${url.protocol}//${url.hostname}${url.port ? ':' + url.port : ''}`;
        } catch {
          return base;
        }
      })();

      // A blank email pays on a placeholder (Paystack needs one; the customer is
      // reached by phone); a typo is refused so the receipt does not bounce.
      const payEmail = paymentEmailFor(email || order.customerEmail, order.orderNumber);
      if (payEmail.error) {
        setSubmitError(payEmail.error);
        setSubmitting(false);
        return;
      }

      const paystackData = await apiFetch<{ authorization_url?: string; authorizationUrl?: string; reference?: string; ref?: string }>(
        `/api/payment/initialize`,
        {
          method: "POST",
          body: JSON.stringify({
            amount: order.totalAmount, // Send in Naira, not kobo
            email: payEmail.email,
            orderNumber: order.orderNumber,
            brand: "SKYAL",
            metadata: { orderNumber: order.orderNumber, brand: "SKYAL" },
            callbackUrl: `${appOrigin}/order/complete?order=${order.orderNumber}`,
          }),
        },
      );
      const authUrl = paystackData?.authorization_url || paystackData?.authorizationUrl;
      const reference = paystackData?.reference || paystackData?.ref;

      if (!authUrl) {
        throw new Error('Paystack authorization URL missing');
      }

      // Store pending payment info for verification after return
      sessionStorage.setItem('skyal_pending_payment', JSON.stringify({ orderNumber: order.orderNumber, reference }));

      // Step 3: Redirect to Paystack checkout
      window.location.href = authUrl;
    } catch (payErr: any) {
      // Order is already created — surface the failure so the customer can retry
      console.warn('Payment init failed:', payErr);
      setPaymentError(payErr?.message || 'Payment could not be initialized. Use the button below to retry.');
      setPaymentProcessing(false);
    }
  };

  const reset = () => {
    setStep(0);
    setServiceType("");
    setQty(1);
    setSla("Standard");
    setRequestedPickupTime("");
    setSelectedOptions({});
    setSelectedVariant("");
    setDelivery("pickup");
    setAddress("");
    setNotes("");
    setUploadFiles([]);
    setReferral("");
    setQuote(null);
    setSubmitError(null);
    setCustomMode(false);
    setCustomDescription("");
    setCustomMaterial("");
    setCustomDimensions("");
  };

  // Check for pending payment to show warning
  const hasPendingPayment = !!sessionStorage.getItem('skyal_pending_payment');

  /* ──────── Success State ──────── */
  if (createdOrder) {
    const quoting = createdOrder.state === "QUOTING";
    return (
      <div className="max-w-[1320px] mx-auto px-4 sm:px-6 lg:px-10 py-12 lg:py-20">
        <div className="max-w-2xl mx-auto text-center">
          <Coord>ORDER RECEIVED</Coord>
          <Heading className="text-4xl sm:text-5xl lg:text-6xl mt-4">
            We&apos;ve got your specs<span className="text-laser">.</span>
          </Heading>
          <p className="text-base text-thread mt-6 leading-relaxed max-w-[560px] mx-auto">
            {quoting ? (
              <>
                Your order <span className="font-mono text-ink">{createdOrder.orderNumber}</span> is
                in — we&apos;re confirming the exact price now. You&apos;ll get a notification,
                then just review and pay.
              </>
            ) : (
              <>
                Your order <span className="font-mono text-ink">{createdOrder.orderNumber}</span> is
                in. We&apos;ll confirm your design and get it on the bed shortly.
              </>
            )}
          </p>

          <div className="mt-10 bg-vellum border border-hairline p-6 text-left">
            <div className="grid grid-cols-2 gap-4 text-sm">
              <div>
                <div className="font-mono text-[10px] uppercase tracking-[0.16em] text-thread mb-1">
                  Service
                </div>
                <div className="text-ink">
                  {createdOrder.serviceLabel || (customMode ? (customDescription || "Custom job") : service?.label) || createdOrder.serviceType || "—"}
                </div>
              </div>
              <div>
                <div className="font-mono text-[10px] uppercase tracking-[0.16em] text-thread mb-1">
                  Quantity
                </div>
                <div className="text-ink">{createdOrder.quantity ?? qty}</div>
              </div>
              <div>
                <div className="font-mono text-[10px] uppercase tracking-[0.16em] text-thread mb-1">
                  Total
                </div>
                <div className="text-ink font-display font-semibold">
                  {formatNaira(createdOrder.totalAmount)}
                </div>
              </div>
              <div>
                <div className="font-mono text-[10px] uppercase tracking-[0.16em] text-thread mb-1">
                  SLA
                </div>
                <div className="text-ink">{createdOrder.sla || sla}</div>
              </div>
            </div>
          </div>

          {quoting && (
            <div className="mt-6 bg-vellum border border-laser/30 p-4 text-left">
              <p className="text-sm text-thread leading-relaxed">
                Awaiting pricing — we&apos;ll confirm the exact price, then just pay.
                No payment is needed right now.
              </p>
            </div>
          )}

          {paymentError && (
            <div className="mt-6 bg-oxblood/10 border-l-2 border-oxblood p-4 text-left">
              <p className="text-sm text-oxblood mb-3">{paymentError}</p>
              <button
                onClick={() => startPayment(createdOrder)}
                disabled={paymentProcessing}
                className="inline-flex items-center gap-2 bg-laser text-white text-sm font-medium px-6 py-3 hover:bg-ink transition-colors disabled:opacity-50"
              >
                {paymentProcessing ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" /> Starting payment…
                  </>
                ) : (
                  <>Retry Payment</>
                )}
              </button>
            </div>
          )}

          <div className="mt-10 flex justify-center gap-4 flex-wrap">
            <button
              onClick={() => onNavigate("track")}
              className="inline-flex items-center gap-2 bg-ink text-bone text-sm font-medium px-6 py-3.5 hover:bg-laser hover:text-white transition-colors"
            >
              Track This Order <ArrowRight className="w-4 h-4" />
            </button>
            <button
              onClick={() => onNavigate("dashboard")}
              className="inline-flex items-center gap-2 border border-ink/25 text-ink text-sm font-medium px-6 py-3.5 hover:border-ink hover:bg-ink hover:text-bone transition-colors"
            >
              Go to Dashboard
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-[1320px] mx-auto px-4 sm:px-6 lg:px-10 py-12 lg:py-20">
      {hasPendingPayment && (
        <div className="mb-6 bg-yellow-50 border border-yellow-200 rounded-lg p-4 max-w-3xl">
          <p className="text-sm text-yellow-800">
            ⚠️ Payment in progress: Please complete your payment on Paystack. After completion, return to this page to confirm.
          </p>
        </div>
      )}
      <Coord>START AN ORDER</Coord>
      <Heading className="text-4xl sm:text-5xl lg:text-6xl mt-4 max-w-[700px]">
        Send us your design — we&apos;ll cut it
      </Heading>

      {/* Step rail — the bed's coordinate progression */}
      <div className="mt-10 flex items-center gap-1 sm:gap-2 overflow-x-auto pb-2">
        {STEPS.map((s, i) => (
          <button
            key={s.n}
            onClick={() => i < step && setStep(i)}
            className={`flex items-center gap-2 shrink-0 px-3 py-2 transition-colors ${
              i === step ? "text-ink" : i < step ? "text-laser cursor-pointer" : "text-thread"
            }`}
          >
            <span className={`font-mono text-xs tnum ${i === step ? "text-laser" : ""}`}>{s.n}</span>
            <span className="text-sm font-medium">{s.label}</span>
            {i < STEPS.length - 1 && <span className="text-kerf ml-1">/</span>}
          </button>
        ))}
      </div>
      <div className="h-px bg-hairline mb-10" />

      <div className="grid grid-cols-1 lg:grid-cols-[1fr_340px] gap-10">
        {/* ── Step body ── */}
        <div>
          {/* What is already in this order. Shown on EVERY step, because "what am
              I actually buying" should never be a surprise on the last one. */}
          {extraItems.length > 0 && (
            <div className="mb-8 border border-ink/15 bg-bone p-4" data-testid="order-items-panel">
              <div className="font-mono text-[10px] uppercase tracking-[0.18em] text-thread mb-3">
                In this order ({extraItems.length + (serviceType ? 1 : 0)})
              </div>
              {/* The piece being configured belongs to the order too, so it can
                  carry the same name as the lines it goes with. */}
              {(service || currentItemLabel) && (
                <div className="mb-3 border-b border-ink/10 pb-3">
                  <div className="text-sm text-ink">
                    {currentItemLabel || service?.label}{" "}
                    <span className="font-mono text-thread tnum">×{qty}</span>
                    <span className="ml-2 font-mono text-[10px] uppercase tracking-wider text-thread/60">editing</span>
                  </div>
                  <input
                    type="text"
                    value={currentGroupLabel}
                    maxLength={60}
                    placeholder="Name this piece (e.g. Cake 1)"
                    aria-label="Name for the piece you are editing"
                    onChange={(e) => setCurrentGroupLabel(e.target.value)}
                    className="mt-1.5 w-full max-w-[240px] border border-ink/15 bg-white px-2 py-1 text-xs text-ink"
                  />
                </div>
              )}
              <ul className="space-y-2.5">
                {extraItems.map((item, i) => (
                  <li key={i} className="flex items-start justify-between gap-3 text-sm">
                    <div className="min-w-0">
                      <div className="text-ink">
                        {item.serviceLabel}{" "}
                        <span className="font-mono text-thread tnum">×{item.quantity}</span>
                      </div>
                      {Object.keys(item.selectedOptions).length > 0 && (
                        <div className="text-xs text-thread mt-0.5">
                          {Object.entries(item.selectedOptions)
                            .map(([k, v]) => `${k.replace(/_/g, " ")}: ${v}`)
                            .join(" · ")}
                        </div>
                      )}
                      {item.files.length > 0 && (
                        <div className="text-xs text-thread mt-0.5">
                          {item.files.length} file{item.files.length > 1 ? "s" : ""}
                        </div>
                      )}
                      {/* Name the piece so the workshop knows two lines are ONE
                          cake — the customer already talks this way. */}
                      <input
                        type="text"
                        value={item.groupLabel ?? ""}
                        maxLength={60}
                        placeholder="Name this piece (e.g. Cake 1)"
                        aria-label={`Name for ${item.serviceLabel}`}
                        onChange={(e) =>
                          setExtraItems((prev) =>
                            prev.map((it, ii) => (ii === i ? { ...it, groupLabel: e.target.value } : it)),
                          )
                        }
                        className="mt-1.5 w-full max-w-[240px] border border-ink/15 bg-white px-2 py-1 text-xs text-ink"
                      />
                    </div>
                    <button
                      onClick={() => removeExtraItem(i)}
                      className="text-thread hover:text-oxblood shrink-0 text-xs underline"
                      aria-label={`Remove ${item.serviceLabel}`}
                    >
                      Remove
                    </button>
                  </li>
                ))}
              </ul>
              <p className="mt-3 text-xs text-thread leading-relaxed">
                One order, one payment, one delivery — and express is charged once for the whole
                order, not once per product.
              </p>
            </div>
          )}

          {step === 0 && (
            <div>
              <h2 className="font-display font-semibold text-2xl text-ink mb-1">Choose a service</h2>
              <p className="text-sm text-thread mb-6">What are we cutting for you?</p>

              {servicesLoading && (
                <div className="border border-hairline bg-vellum p-8 flex items-center gap-3">
                  <Loader2 className="w-5 h-5 text-laser animate-spin" />
                  <span className="text-sm text-thread">Loading services…</span>
                </div>
              )}

              {servicesError && !servicesLoading && (
                <div className="border-l-2 border-leather bg-vellum p-6">
                  <div className="flex items-start gap-2 text-leather">
                    <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
                    <p className="text-sm">{servicesError}</p>
                  </div>
                </div>
              )}

              {!servicesLoading && !servicesError && services.length === 0 && (
                <div className="border border-hairline bg-vellum p-8 text-center">
                  <p className="text-sm text-thread">No services available right now. Please check back shortly.</p>
                </div>
              )}

              {customMode && (
                <div className="mb-6 border border-laser/40 bg-laser/5 p-5">
                  <div className="font-mono text-[10px] uppercase tracking-[0.18em] text-laser mb-2">
                    Custom job mode
                  </div>
                  <p className="text-sm text-thread leading-relaxed">
                    You&apos;re ordering a bespoke job (from chat or the &ldquo;Something else&rdquo; option).
                    Describe it on the next step — we&apos;ll confirm the exact price quickly.
                  </p>
                  <button
                    onClick={() => { setCustomMode(false); setStep(0); }}
                    className="text-xs text-laser hover:text-ink underline underline-offset-2 mt-3"
                  >
                    ← Browse catalog services instead
                  </button>
                </div>
              )}

              {!customMode && !servicesLoading && !servicesError && services.length > 0 && (
                <div className="mb-5">
                  <input
                    type="search"
                    value={serviceSearch}
                    onChange={(e) => setServiceSearch(e.target.value)}
                    placeholder="Search services by name, category or description…"
                    aria-label="Search services"
                    data-testid="service-search"
                    className="w-full border border-hairline bg-bone px-4 py-3 text-sm text-ink placeholder:text-thread focus:border-laser focus:outline-none"
                  />
                  <p className="mt-2 font-mono text-[10px] uppercase tracking-[0.12em] text-thread">
                    Tap a service to choose it · “View photos” enlarges the picture
                  </p>
                </div>
              )}

              {!customMode && !servicesLoading && !servicesError && services.length > 0 && filteredServices.length === 0 && (
                <div className="border border-hairline bg-vellum p-8 text-center">
                  <p className="text-sm text-thread">
                    No services match “{serviceSearch}”. Try a shorter search.
                  </p>
                </div>
              )}

              {!customMode && !servicesLoading && !servicesError && servicesByCategory.map(([cat, list]) => (
                <div key={cat} className="mb-8 last:mb-0">
                  <div className="font-mono text-[10px] uppercase tracking-[0.18em] text-thread mb-3">
                    {categoryLabel(cat)} · {list.length}
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {list.map((s) => (
                      <div
                        key={s.id}
                        role="button"
                        tabIndex={0}
                        onClick={() => {
                          setServiceType(s.type);
                          // Options are per-service — never carry a previous
                          // service's selection into the next one.
                          setSelectedOptions({});
                          setSelectedVariant("");
                          setCustomMode(false);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            setServiceType(s.type);
                            setSelectedOptions({});
                            setSelectedVariant("");
                            setCustomMode(false);
                          }
                        }}
                        className={`group cursor-pointer text-left p-5 border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-laser ${
                          serviceType === s.type
                            ? "border-laser bg-vellum"
                            : "border-hairline bg-bone hover:border-laser"
                        }`}
                      >
                        <ServiceImageCarousel images={s.images} alt={s.label} />
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <div className="font-display font-semibold text-lg text-ink mt-0.5 group-hover:text-laser group-hover:underline">{s.label}</div>
                            <div className="text-[13px] text-thread mt-1.5 leading-relaxed">{s.description}</div>
                          </div>
                          {serviceType === s.type && <Check className="w-5 h-5 text-laser shrink-0" />}
                        </div>
                        <div className="mt-3 flex items-center justify-between">
                          <div className="font-mono text-xs text-ink tnum">
                            {formatNaira(s.basePriceNaira)} <span className="text-thread">{s.unit}</span>
                          </div>
                          <div className="font-mono text-[10px] uppercase tracking-[0.12em] text-thread">
                            {s.standardLeadTime}
                          </div>
                        </div>
                        {/* The card's own action, written out: the picture is a
                            picture, this is what selects the service. */}
                        <div className="mt-3 flex items-center justify-between border-t border-hairline pt-3">
                          <span
                            className={`font-mono text-[10px] uppercase tracking-[0.14em] ${
                              serviceType === s.type ? "text-ink" : "text-laser"
                            }`}
                          >
                            {serviceType === s.type ? "Selected" : "Select this service"}
                          </span>
                          <ArrowRight
                            className="w-4 h-4 text-laser transition-transform group-hover:translate-x-1"
                            aria-hidden
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ))}

              {/* Something else / custom job — no catalog match needed */}
              {!customMode && !servicesLoading && !servicesError && (
                <button
                  onClick={() => setCustomRequestOpen(true)}
                  className="w-full text-left p-5 border border-dashed border-ink/30 bg-bone hover:border-laser hover:bg-vellum transition-colors"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="font-display font-semibold text-lg text-ink mt-0.5">
                        Something else / custom job
                      </div>
                      <div className="text-[13px] text-thread mt-1.5 leading-relaxed">
                        Cutting jeans, engraving wood, a bespoke piece? Describe it and we&apos;ll
                        confirm the exact price fast.
                      </div>
                    </div>
                    <ArrowRight className="w-5 h-5 text-laser shrink-0 mt-1" />
                  </div>
                </button>
              )}
            </div>
          )}

          {step === 1 && (customMode ? (
            <div>
              <h2 className="font-display font-semibold text-2xl text-ink mb-1">Describe your job</h2>
              <p className="text-sm text-thread mb-6">
                Tell us what you need — we&apos;ll confirm the exact price quickly.
              </p>
              <div className="space-y-6">
                <div>
                  <label className="font-mono text-[10px] uppercase tracking-[0.18em] text-thread">
                    What do you need?
                  </label>
                  <textarea
                    rows={3}
                    value={customDescription}
                    onChange={(e) => setCustomDescription(e.target.value)}
                    placeholder="e.g. Cut my jeans into a pattern · Engrave a wooden tray · A bespoke acrylic sign…"
                    className="mt-2 w-full bg-bone border border-hairline px-4 py-3 text-sm text-ink focus:border-laser outline-none resize-none"
                    required
                  />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="font-mono text-[10px] uppercase tracking-[0.18em] text-thread">
                      Material <span className="lowercase">(optional)</span>
                    </label>
                    <input
                      type="text"
                      value={customMaterial}
                      onChange={(e) => setCustomMaterial(e.target.value)}
                      placeholder="denim, wood, acrylic…"
                      className="mt-2 w-full bg-bone border border-hairline px-4 py-3 text-sm text-ink focus:border-laser outline-none"
                    />
                  </div>
                  <div>
                    <label className="font-mono text-[10px] uppercase tracking-[0.18em] text-thread">
                      Size / notes <span className="lowercase">(optional)</span>
                    </label>
                    <input
                      type="text"
                      value={customDimensions}
                      onChange={(e) => setCustomDimensions(e.target.value)}
                      placeholder="waist 34, length 40…"
                      className="mt-2 w-full bg-bone border border-hairline px-4 py-3 text-sm text-ink focus:border-laser outline-none"
                    />
                  </div>
                </div>
              </div>
            </div>
          ) : service && (
            <div>
              <h2 className="font-display font-semibold text-2xl text-ink mb-1">Specify details</h2>
              <p className="text-sm text-thread mb-6">{service.label} — how much, how fast?</p>

              <div className="space-y-7">
                <div>
                  <label className="font-mono text-[10px] uppercase tracking-[0.18em] text-thread">
                    Quantity
                  </label>
                  <div className="flex items-center gap-4 mt-2">
                    <input
                      type="range"
                      min={1}
                      max={500}
                      value={qty}
                      onChange={(e) => setQty(Number(e.target.value))}
                      className="flex-1 accent-laser"
                    />
                    <input
                      type="number"
                      min={1}
                      value={qty}
                      onChange={(e) => setQty(Math.max(1, Number(e.target.value)))}
                      className="w-24 bg-bone border border-hairline px-3 py-2 font-mono text-sm text-ink tnum focus:border-laser outline-none"
                    />
                    <span className="text-xs text-thread">{service.unit}</span>
                  </div>
                </div>

                <div>
                  <label className="font-mono text-[10px] uppercase tracking-[0.18em] text-thread">
                    Turnaround
                  </label>
                  <div className="grid grid-cols-2 gap-3 mt-2">
                    {SLA_OPTIONS.map((o) => {
                      const disabled = o.id === "Express" && !service.allowExpress;
                      return (
                        <button
                          key={o.id}
                          onClick={() => !disabled && setSla(o.id)}
                          disabled={disabled}
                          className={`p-4 border text-left transition-colors ${
                            sla === o.id
                              ? "border-laser bg-vellum"
                              : disabled
                                ? "border-hairline opacity-40 cursor-not-allowed"
                                : "border-hairline hover:border-ink/40"
                          }`}
                        >
                          <div className="font-display font-semibold text-ink">{o.label}</div>
                          <div className="font-mono text-xs text-thread tnum mt-0.5">
                            {o.id === "Express" && service.expressLeadTime
                              ? service.expressLeadTime
                              : service.standardLeadTime}
                          </div>
                          {disabled && (
                            <div className="font-mono text-[10px] uppercase tracking-[0.12em] text-thread mt-1">
                              not available
                            </div>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {((service.optionFields?.length ?? 0) > 0 || (service.options?.length ?? 0) > 0) && (
                  <div>
                    <label className="font-mono text-[10px] uppercase tracking-[0.18em] text-thread">
                      Options
                    </label>
                    <OptionFieldsBlock
                      service={service}
                      values={selectedOptions}
                      onChange={setSelectedOptions}
                      variant={selectedVariant}
                      onVariantChange={setSelectedVariant}
                      errors={optionValidation.errors}
                    />
                    <RequiredOptionsHint missing={requiredOptionLabels} />
                  </div>
                )}

                <div>
                  <label className="font-mono text-[10px] uppercase tracking-[0.18em] text-thread">
                    Design files <span className="lowercase">(up to 5, max 10MB each)</span>
                  </label>
                  {preloadedFiles.length > 0 && (
                    <div className="mt-2 text-xs text-thread">
                      {preloadedFiles.length} image{preloadedFiles.length > 1 ? "s" : ""} attached from chat:{" "}
                      {preloadedFiles.map((f) => f.name).join(", ")}
                    </div>
                  )}
                  <label
                    className={`mt-2 flex items-center gap-3 border border-dashed p-4 cursor-pointer transition-colors ${
                      dragActive ? "border-laser bg-vellum" : "border-ink/30 bg-bone hover:border-laser"
                    }`}
                    onDragOver={(e) => {
                      e.preventDefault();
                      setDragActive(true);
                    }}
                    onDragLeave={() => setDragActive(false)}
                    onDrop={(e) => {
                      e.preventDefault();
                      setDragActive(false);
                      addSelectedFiles(Array.from(e.dataTransfer.files));
                    }}
                  >
                    <Upload className="w-5 h-5 text-thread" />
                    <span className="text-sm text-ink">
                      {uploadFiles.length > 0
                        ? `${uploadFiles.length} file${uploadFiles.length > 1 ? 's' : ''} selected`
                        : "Drop files or click to upload — any format"}
                    </span>
                    <input
                      type="file"
                      multiple
                      className="hidden"
                      onChange={(e) => {
                        const input = e.target;
                        const selectedFiles = Array.from(input.files || []);
                        input.value = "";
                        addSelectedFiles(selectedFiles);
                      }}
                    />
                  </label>
                  {/* Thumbnails so the customer can confirm the right file was
                      picked, right where they picked it. */}
                  {uploadFiles.length > 0 && (
                    <DesignFileThumbs files={uploadFiles} className="mt-2" />
                  )}
                  {uploadFiles.length > 0 && (
                    <div className="mt-2 space-y-1">
                      {uploadFiles.map((f, i) => (
                        <div key={i} className="flex items-center gap-2 text-xs text-thread">
                          <span className="font-mono">{f.name}</span>
                          <span className="text-thread/50">({(f.data.length / 1024).toFixed(0)}KB)</span>
                          <button
                            onClick={() => setUploadFiles(uploadFiles.filter((_, j) => j !== i))}
                            className="text-oxblood hover:text-ink ml-auto"
                          >
                            ✕
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div>
                  <label className="font-mono text-[10px] uppercase tracking-[0.18em] text-thread">
                    Notes <span className="lowercase">(optional)</span>
                  </label>
                  <textarea
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    rows={3}
                    placeholder="Grain direction, finish, repeat pattern, anything we should know…"
                    className="mt-2 w-full bg-bone border border-hairline px-4 py-3 text-sm text-ink focus:border-laser outline-none resize-none"
                  />
                </div>

                {/* Buying more than one thing? Set this product aside and
                    configure the next one — pickup, delivery and contact details
                    stay put, because they belong to the order. */}
                {(
                  <button
                    type="button"
                    onClick={addCurrentItemToOrder}
                    disabled={customMode ? !customDescription.trim() : !serviceType}
                    data-testid="order-add-another-item"
                    className="w-full text-left p-4 border border-dashed border-ink/30 bg-bone hover:border-laser hover:bg-vellum transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    <div className="flex items-center gap-3">
                      <span className="font-display font-semibold text-lg text-laser leading-none">+</span>
                      <div className="min-w-0">
                        <div className="font-medium text-ink text-sm">
                          Add another product to this order
                        </div>
                        <div className="text-xs text-thread mt-0.5 leading-relaxed">
                          {customMode
                            ? "Keep this job on the order and add a catalog product beside it — one order, one payment."
                            : "Another logo, a matching topper, a second size — all on one order and one payment."}
                        </div>
                      </div>
                    </div>
                  </button>
                )}
              </div>
            </div>
          ))}

          {step === 2 && (
            <div>
              <h2 className="font-display font-semibold text-2xl text-ink mb-1">When do you need it?</h2>
              <p className="text-sm text-thread mb-6">
                Pick a future weekday pickup time — we price express tiers from it
                (same-day and rush orders cost more).
              </p>
              <PickupDateTimePicker
                value={requestedPickupTime}
                onChange={setRequestedPickupTime}
              />
            </div>
          )}

          {step === 3 && (
            <div>
              <h2 className="font-display font-semibold text-2xl text-ink mb-1">Delivery</h2>
              <p className="text-sm text-thread mb-6">How should your pieces reach you?</p>
              <div className="space-y-3">
                {DELIVERY_OPTIONS.map((o) => (
                  <button
                    key={o.id}
                    onClick={() => setDelivery(o.id)}
                    className={`w-full flex items-center justify-between p-5 border text-left transition-colors ${
                      delivery === o.id ? "border-laser bg-vellum" : "border-hairline hover:border-ink/40"
                    }`}
                  >
                    <div>
                      <div className="font-display font-semibold text-ink">{o.label}</div>
                      <div className="text-[13px] text-thread mt-0.5">{o.detail}</div>
                    </div>
                    <div className="font-mono text-sm text-ink tnum">
                      {o.cost === 0 ? "free" : formatNaira(o.cost)}
                    </div>
                  </button>
                ))}
              </div>
              {delivery !== "pickup" && (
                <div className="mt-6">
                  {savedAddresses.length > 0 && (
                    <div className="mb-3">
                      <label htmlFor="savedAddressPick" className="font-mono text-[10px] uppercase tracking-[0.18em] text-thread">
                        Use saved address
                      </label>
                      <select
                        id="savedAddressPick"
                        value=""
                        onChange={(e) => {
                          const found = savedAddresses.find((a) => a.id === e.target.value);
                          if (found) setAddress(fullSavedAddress(found));
                        }}
                        className="mt-2 w-full bg-bone border border-hairline px-4 py-3 text-sm text-ink focus:border-laser outline-none"
                      >
                        <option value="">Select a saved address…</option>
                        {savedAddresses.map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.label}
                            {a.isDefault ? " (default)" : ""} — {fullSavedAddress(a).slice(0, 60)}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                  <label className="font-mono text-[10px] uppercase tracking-[0.18em] text-thread">
                    Delivery address <span className="lowercase">(search or click the map)</span>
                  </label>
                  <AddressPicker
                    token={process.env.NEXT_PUBLIC_MAPBOX_TOKEN || ""}
                    value={address}
                    onChange={setAddress}
                  />
                  {quoteError && (
                    <p className="mt-2 text-sm text-oxblood flex items-start gap-1.5" role="alert">
                      <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
                      <span>{quoteError}</span>
                    </p>
                  )}
                </div>
              )}
              <div className="mt-6">
                <label className="font-mono text-[10px] uppercase tracking-[0.18em] text-thread">
                  Referral code <span className="lowercase">(optional)</span>
                </label>
                <input
                  value={referral}
                  onChange={(e) => setReferral(e.target.value)}
                  placeholder="Got a code from a friend?"
                  className="mt-2 w-full bg-bone border border-hairline px-4 py-3 text-sm text-ink focus:border-laser outline-none"
                />
              </div>
            </div>
          )}

          {step === 4 && (
            <div>
              <h2 className="font-display font-semibold text-2xl text-ink mb-1">Your details</h2>
              <p className="text-sm text-thread mb-6">So we can send the quote and reach you.</p>
              <div className="space-y-5">
                <Field label="Name" value={name} onChange={setName} placeholder="Company or individual" />
                <div>
                  <Field label="Phone" value={phone} onChange={setPhone} placeholder="0803 000 0000" type="tel" />
                  {phone.trim() && !phoneValid && (
                    <p className="text-xs text-oxblood mt-2" role="alert">
                      Enter a valid Nigerian phone number (e.g. 0803 000 0000).
                    </p>
                  )}
                </div>
                <div>
                  <Field label="Email (optional)" value={email} onChange={setEmail} placeholder="you@studio.com" type="email" />
                </div>
                <p className="text-xs text-thread">
                  We verify returning customers by phone — no password. New here? We&apos;ll save your details for next time.
                </p>
              </div>
            </div>
          )}

          {step === 5 && (
            <div>
              <h2 className="font-display font-semibold text-2xl text-ink mb-1">Review &amp; confirm</h2>
              <p className="text-sm text-thread mb-6">Check everything looks right.</p>
              <dl className="divide-y divide-hairline border-y border-hairline">
                {/* EVERY product, not just the last one typed. Naming a single
                    service here while the Pay button charges for all of them is
                    how a customer ends up paying for three and seeing one. */}
                {extraItems.length > 0 ? (
                  <>
                    <Row k="Products" v={`${extraItems.length + 1}`} />
                    {extraItems.map((item, i) => (
                      <Row
                        key={i}
                        k={item.serviceLabel}
                        v={`×${item.quantity}${
                          Object.keys(item.selectedOptions).length > 0
                            ? ` · ${Object.entries(item.selectedOptions)
                                .map(([k, v]) => `${k.replace(/_/g, " ")}: ${v}`)
                                .join(" · ")}`
                            : ""
                        }`}
                      />
                    ))}
                    <Row
                      k={customMode ? customDescription || "Custom job" : service?.label ?? "—"}
                      v={`×${qty}${
                        (service?.optionFields?.length ?? 0) > 0
                          ? ` · ${service!.optionFields!
                              .map((f) => `${f.label}: ${selectedOptions[f.key] || "—"}`)
                              .join(" · ")}`
                          : selectedVariant
                            ? ` · Option: ${selectedVariant}`
                            : ""
                      }`}
                    />
                  </>
                ) : (
                  <>
                    <Row k="Service" v={customMode ? (customDescription || "Custom job") : service ? `${service.label} · ${categoryLabel(service.category)}` : "—"} />
                    {customMode && (customMaterial || customDimensions) && (
                      <Row k="Material / size" v={[customMaterial, customDimensions].filter(Boolean).join(" · ")} />
                    )}
                    <Row k="Quantity" v={customMode ? `${qty}` : `${qty} ${service?.unit ?? ""}`} />
                    {(service?.optionFields?.length ?? 0) > 0
                      ? service!.optionFields!.map((f) => (
                          <Row
                            key={f.key}
                            k={f.label}
                            v={selectedOptions[f.key] || "—"}
                          />
                        ))
                      : selectedVariant
                        ? <Row k="Option" v={selectedVariant} />
                        : null}
                  </>
                )}
                <Row k="Turnaround" v={sla} />
                {pickupValid && <Row k="Pickup" v={formatPickupISO(requestedPickupTime)} />}
                {extraItems.length > 0 && (
                  <Row
                    k="Design files"
                    v={`${extraItems.reduce((n, i) => n + i.files.length, 0) + uploadFiles.length}`}
                  />
                )}
                <Row k="Delivery" v={delivOption?.label ?? "—"} />
                {delivery !== "pickup" && address && <Row k="Address" v={address} />}
                <Row k="Name" v={name || "—"} />
                <Row k="Phone" v={phone || "—"} />
                {email && <Row k="Email" v={email} />}
                {uploadFiles.length > 0 && <Row k="Design files" v={uploadFiles.map(f => f.name).join(', ')} />}
                {notes && <Row k="Notes" v={notes} />}
              </dl>
              {/* Last chance to catch a wrong attachment before paying. */}
              {uploadFiles.length > 0 && (
                <div className="mt-4">
                  <div className="font-mono text-[10px] uppercase tracking-[0.16em] text-thread mb-2">
                    Attached designs · click to enlarge
                  </div>
                  <DesignFileThumbs files={uploadFiles} />
                </div>
              )}
              <div className="mt-6 flex items-baseline justify-between bg-vellum border border-hairline p-5">
                <div>
                  <div className="font-mono text-[10px] uppercase tracking-[0.18em] text-thread">
                    {quoteLoading ? "calculating…" : "estimated total"}
                  </div>
                  <div className="text-xs text-thread mt-0.5">
                    {customMode
                      ? "We'll confirm the exact price — pay once it's ready"
                      : quote
                        ? "Live quote · the price you pay is confirmed below"
                        : "Final price confirmed in your quote"}
                  </div>
                </div>
                <div className="font-display font-semibold text-3xl text-ink tnum">
                  {customMode ? "—" : formatNaira(quoteTotal)}
                </div>
              </div>
              {submitError && (
                <div className="mt-4 border-l-2 border-leather bg-vellum p-4 flex items-start gap-2 text-leather">
                  <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
                  <p className="text-sm">{submitError}</p>
                </div>
              )}
              <p className="text-xs text-thread mt-3">
                Payment is processed securely via Paystack after we confirm your order.
              </p>
            </div>
          )}

          {/* Nav buttons */}
          <div className="flex items-center justify-between mt-10">
            <button
              onClick={() => (step === 0 ? onNavigate("home") : setStep(step - 1))}
              className="inline-flex items-center gap-2 text-sm text-thread hover:text-ink transition-colors"
            >
              <ArrowLeft className="w-4 h-4" /> {step === 0 ? "Home" : "Back"}
            </button>
            {step < 5 ? (
              <button
                onClick={() => canNext && setStep(step + 1)}
                disabled={!canNext}
                className="inline-flex items-center gap-2 bg-ink text-bone text-sm font-medium px-7 py-3.5 hover:bg-laser hover:text-white transition-colors active:scale-[0.98] disabled:opacity-30 disabled:cursor-not-allowed"
              >
                Continue <ArrowRight className="w-4 h-4" />
              </button>
            ) : (
              <button
                onClick={submit}
                disabled={submitting || paymentProcessing}
                className="inline-flex items-center gap-2 bg-laser text-white text-sm font-medium px-7 py-3.5 hover:bg-ink hover:text-bone transition-colors active:scale-[0.98] disabled:opacity-50"
              >
                {paymentProcessing ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" /> Processing payment...
                  </>
                ) : submitting ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" /> Creating order...
                  </>
                ) : customMode ? (
                  <>
                    Place Custom Order <Check className="w-4 h-4" />
                  </>
                ) : (
                  <>
                    Pay & Submit <Check className="w-4 h-4" />
                  </>
                )}
              </button>
            )}
          </div>
        </div>

        {/* ── Live quote sidebar ── */}
        <aside className="lg:sticky lg:top-24 h-fit">
          <div className="leather-surface grain text-bone p-6 relative overflow-hidden">
            <div className="font-mono text-[10px] uppercase tracking-[0.18em] text-bone/60 mb-4">
              live quote
            </div>
            {customMode ? (
              <>
                <div className="font-display font-semibold text-xl">Custom job</div>
                <div className="text-sm text-bone/70 mt-1">
                  {customDescription || "Describe your job on the form"}
                  {customMaterial ? ` · ${customMaterial}` : ""}
                </div>
                <div className="my-5 h-px bg-bone/20" />
                <div className="flex items-baseline justify-between">
                  <span className="text-sm text-bone/70">Price</span>
                  <span className="font-display font-semibold text-3xl tnum">—</span>
                </div>
                <div className="mt-3 text-[11px] text-bone/60 leading-relaxed">
                  We&apos;ll confirm the exact price right after you submit — usually within minutes.
                </div>
              </>
            ) : service ? (
              <>
                <div className="font-display font-semibold text-xl">{service.label}</div>
                <div className="text-sm text-bone/70 mt-1">
                  {qty} {service.unit} · {sla}
                </div>
                <div className="my-5 h-px bg-bone/20" />
                <Line k="Cutting" v={formatNaira(baseSubtotal)} />
                {quote ? (
                  expressSurcharge > 0 && <Line k="Express" v={`+${formatNaira(expressSurcharge)}`} />
                ) : (
                  fallbackTierPct > 0 && (
                    <Line
                      k="Express tier"
                      v={`+${formatNaira(Math.round(baseSubtotal * fallbackTierPct))}`}
                    />
                  )
                )}
                <Line k="Delivery" v={deliveryFee === 0 ? "free" : formatNaira(deliveryFee)} />
                {quoteLoading && (
                  <div className="flex items-center gap-1.5 mt-1 text-[11px] text-bone/60">
                    <Loader2 className="w-3 h-3 animate-spin" /> recalculating…
                  </div>
                )}
                <div className="my-4 h-px bg-bone/20" />
                <div className="flex items-baseline justify-between">
                  <span className="text-sm text-bone/70">Est. total</span>
                  <span className="font-display font-semibold text-3xl tnum">{formatNaira(quoteTotal)}</span>
                </div>
                {quote?.breakdown?.leadTime && (
                  <div className="mt-3 font-mono text-[10px] uppercase tracking-[0.14em] text-bone/60">
                    lead time · {quote.breakdown.leadTime}
                  </div>
                )}
                {/* Why the total is what it is. A minimum-charge order shows a
                    total that does not match its own lines ("Custom Fabric
                    Cutting": ₦10,000 of lines, ₦20,000 to pay) and the engine's
                    explanation was being dropped on the floor. */}
                {noteList(quote?.breakdown?.notes).length > 0 && (
                  <ul className="mt-4 pt-4 border-t border-bone/20 space-y-1.5" data-testid="quote-notes">
                    {noteList(quote?.breakdown?.notes).map((note) => (
                      <li key={note} className="text-xs text-bone/70 leading-relaxed flex gap-2">
                        <span className="text-laser" aria-hidden="true">·</span>
                        <span>{note}</span>
                      </li>
                    ))}
                  </ul>
                )}
                {quote?.availability && (
                  <div className="mt-4 pt-4 border-t border-bone/20">
                    <AvailabilityLine availability={quote.availability} />
                  </div>
                )}
              </>
            ) : (
              <p className="text-sm text-bone/70 leading-relaxed">
                Pick a service to see a live estimate, or choose &ldquo;Something else / custom job&rdquo; for bespoke work.
              </p>
            )}
          </div>
          <div className="mt-4 font-mono text-[10px] uppercase tracking-[0.14em] text-thread leading-relaxed px-1">
            Quotes valid 14 days · ±1mm tolerance · 5% restock on cancel before cut
          </div>
        </aside>
      </div>

      <CustomRequestDialog
        open={customRequestOpen}
        onClose={() => setCustomRequestOpen(false)}
        brand="SKYAL"
      />
    </div>
  );
}

function Field({
  label,
  value,
  onChange,
  placeholder,
  type = "text",
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  type?: string;
}) {
  return (
    <div>
      <label className="font-mono text-[10px] uppercase tracking-[0.18em] text-thread">{label}</label>
      <input
        type={type}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="mt-2 w-full bg-bone border-b border-hairline px-0 py-2.5 text-base text-ink focus:border-laser outline-none placeholder:text-thread/40"
      />
    </div>
  );
}

function Row({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex justify-between gap-4 py-3.5">
      <dt className="font-mono text-[10px] uppercase tracking-[0.16em] text-thread pt-0.5">{k}</dt>
      <dd className="text-sm text-ink text-right max-w-[60%]">{v}</dd>
    </div>
  );
}

function Line({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex justify-between text-sm py-1">
      <span className="text-bone/70">{k}</span>
      <span className="font-mono tnum text-bone">{v}</span>
    </div>
  );
}
