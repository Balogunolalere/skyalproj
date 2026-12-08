"use client";

import { useEffect, useMemo, useState } from "react";
import { apiFetch, ApiError } from "@/lib/api";
import { noteList } from "@/lib/quote-notes";
import { formatNaira, type ViewId } from "../data";
import { Coord, Heading } from "../primitives";
import { ArrowRight, Loader2, AlertCircle } from "lucide-react";
import {
  buildQuotePayload,
  isValidPickupISO,
  missingRequiredOptionFields,
  summarizeOptionErrors,
  validateOptionValues,
  type OptionField,
} from "@/lib/order";
import { OptionFieldsBlock, RequiredOptionsHint } from "../OptionFieldsBlock";
import { PickupDateTimePicker } from "../PickupDateTimePicker";
import { groupServices, setCategoryLabels } from "@/lib/service-groups";
import {
  type BusinessCalendar,
  DEFAULT_BUSINESS_CALENDAR,
  fmtClock,
  getBusinessCalendar,
} from "@/lib/business-calendar";
import { usePreviewFonts } from "@/lib/preview-fonts";


interface Service {
  id: string;
  type: string;
  label: string;
  description: string;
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
  addOnsTotal?: number;
  discount?: number;
  deliveryFee?: number;
  finalPriceNaira?: number;
  sla?: string;
  leadTime?: string;
  quantity?: number;
  /**
   * The engine's own explanation of the price — why a minimum was applied, that
   * production starts at the next opening, that the customer supplies material.
   * An ARRAY (it was untyped here, so nothing could ever read it).
   */
  notes?: string[] | string;
  [k: string]: unknown;
}

interface QuoteResponse {
  quoteNaira: number;
  breakdown?: QuoteBreakdown;
}

type DeliveryOption = "pickup" | "local" | "nationwide" | "";
type Sla = "Standard" | "Express";

const DELIVERY_OPTIONS: { value: DeliveryOption; label: string; hint: string }[] = [
  { value: "pickup", label: "Pickup", hint: "Wempco Rd, Ogba, Ikeja" },
  { value: "local", label: "Local delivery", hint: "Within Lagos" },
  { value: "nationwide", label: "Nationwide waybill", hint: "Outside Lagos" },
];

function buildDeliveryBody(opt: DeliveryOption): Record<string, unknown> {
  if (opt === "pickup") return { deliveryMethod: "PICKUP" };
  if (opt === "local") return { deliveryMethod: "LOCAL_DELIVERY", deliveryDistanceKm: 10 };
  if (opt === "nationwide") return { deliveryMethod: "NATIONWIDE_WAYBILL", deliveryDistanceKm: 80 };
  return {};
}

export default function CalculatorView({
  onNavigate,
  onCustomQuote,
}: {
  onNavigate: (v: ViewId) => void;
  /** Open the order form in custom mode ("Something else / custom job"). */
  onCustomQuote?: () => void;
}) {
  const [services, setServices] = useState<Service[]>([]);
  const [servicesLoading, setServicesLoading] = useState(true);
  const [servicesError, setServicesError] = useState<string | null>(null);

  const [serviceType, setServiceType] = useState("");
  const [quantity, setQuantity] = useState(1);
  const [sla, setSla] = useState<Sla>("Standard");
  const [delivery, setDelivery] = useState<DeliveryOption>("");
  // Required by the backend quote engine.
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
  // Service options (structured wins over legacy — never both).
  const [selectedOptions, setSelectedOptions] = useState<Record<string, string>>({});
  /** Per-field option errors, shown only after a calculate/submit attempt and
   *  cleared for each field the customer then edits. */
  const [optionErrors, setOptionErrors] = useState<Record<string, string>>({});
  const [selectedVariant, setSelectedVariant] = useState("");

  const [breakdown, setBreakdown] = useState<QuoteBreakdown | null>(null);
  const [total, setTotal] = useState<number | null>(null);
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [searched, setSearched] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setServicesLoading(true);
      try {
        const [data] = await Promise.all([
          apiFetch<Service[]>(`/api/services?brand=SKYAL`, { cache: 'default' }),
          // Same category names as the order page — one backend source.
          apiFetch<{ labels: Record<string, string> }>('/api/service-categories', { cache: 'default' })
            .then((r) => setCategoryLabels(r?.labels))
            .catch(() => {}),
        ]);
        if (cancelled) return;
        const list = Array.isArray(data) ? data : [];
        setServices(list);
        if (list.length) setServiceType(list[0].type);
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

  const selectedService = useMemo(
    () => services.find((s) => s.type === serviceType) || null,
    [services, serviceType],
  );

  // Preview stylesheet only when this service actually offers fonts.
  usePreviewFonts((selectedService?.optionFields ?? []).some((f) => f.type === "font"));

  // If the currently-selected service doesn't allow Express, force Standard.
  useEffect(() => {
    if (selectedService && !selectedService.allowExpress && sla === "Express") {
      setSla("Standard");
    }
  }, [selectedService, sla]);

  const calculate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!serviceType) {
      setQuoteError("Pick a service first.");
      return;
    }
    if (!requestedPickupTime || !isValidPickupISO(requestedPickupTime, Date.now(), cal)) {
      setQuoteError(
        `Pick a future working day pickup time (Mon–Fri, not a public holiday, ${fmtClock(cal.openMinute)}–${fmtClock(cal.closeMinute)} Lagos) first.`,
      );
      return;
    }
    // The whole option contract, not just "is it filled in": a number out of
    // range or a stale choice used to travel to the server and come back as a
    // 400 INVALID_ORDER_INPUT.
    const opts = validateOptionValues(selectedService?.optionFields, selectedOptions);
    setOptionErrors(opts.errors);
    if (!opts.valid) {
      setQuoteError(summarizeOptionErrors(opts.errors) ?? "Please complete the required options.");
      return;
    }
    setQuoteLoading(true);
    setQuoteError(null);
    setSearched(true);
    try {
      const data = await apiFetch<QuoteResponse>(`/api/services/quote`, {
        method: "POST",
        body: JSON.stringify(
          buildQuotePayload({
            serviceType,
            quantity: Math.max(1, quantity || 1),
            sla,
            requestedPickupTime,
            selectedVariant: selectedVariant || undefined,
            selectedOptions:
              Object.keys(selectedOptions).length > 0 ? selectedOptions : undefined,
            ...buildDeliveryBody(delivery),
          }),
        ),
      });
      const result = data;
      setBreakdown(result.breakdown || null);
      setTotal(result.breakdown?.finalPriceNaira ?? result.quoteNaira ?? 0);
    } catch (err) {
      setQuoteError(err instanceof Error ? err.message : "Could not calculate a quote. Try again.");
      setBreakdown(null);
      setTotal(null);
    } finally {
      setQuoteLoading(false);
    }
  };

  const rows: { label: string; value: number | undefined; muted?: boolean }[] = [
    { label: "Service", value: breakdown?.basePrice },
    {
      label: `Quantity${breakdown?.quantity ? ` × ${breakdown.quantity}` : ""}`,
      value: undefined,
      muted: true,
    },
    { label: "Express surcharge", value: breakdown?.expressSurcharge },
    { label: "Add-ons", value: breakdown?.addOnsTotal },
    { label: "Discount", value: breakdown?.discount },
    { label: "Delivery fee", value: breakdown?.deliveryFee },
  ].filter((r) => r.muted || (typeof r.value === "number" && r.value !== 0));

  return (
    <div className="max-w-[1320px] mx-auto px-4 sm:px-6 lg:px-10 py-12 lg:py-20">
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-10 lg:gap-24 items-start">
        {/* Left — Hero copy + form */}
        <div>
          <Coord>PRICE CALCULATOR</Coord>
          <Heading className="text-4xl sm:text-5xl lg:text-6xl mt-4">
            Estimate your job
          </Heading>
          <p className="text-base text-thread mt-6 max-w-[440px] leading-relaxed">
            Pick a service, quantity, turnaround, and delivery option to get an
            instant estimate. Final pricing is confirmed when you place an order.
          </p>

          <form onSubmit={calculate} className="mt-8 sm:mt-12 space-y-6">
            {/* Service */}
            <div className="space-y-2">
              <label htmlFor="serviceType" className="font-mono text-[10px] uppercase tracking-[0.18em] text-thread">
                <span className="text-laser">01</span> Service
              </label>
              {servicesLoading ? (
                <div className="flex items-center gap-3 bg-bone border border-hairline px-4 py-3">
                  <Loader2 className="w-4 h-4 text-laser animate-spin" />
                  <span className="text-sm text-thread">Loading services…</span>
                </div>
              ) : servicesError ? (
                <div className="border-l-2 border-leather bg-vellum p-4 text-sm text-leather">
                  {servicesError}
                </div>
              ) : (
                <select
                  id="serviceType"
                  value={serviceType}
                  onChange={(e) => {
                    setServiceType(e.target.value);
                    // Options are per-service — reset the previous selection.
                    setSelectedOptions({});
                    setSelectedVariant("");
                  }}
                  className="w-full bg-bone border border-hairline px-4 py-3 text-sm text-ink focus:border-laser outline-none"
                >
                  {groupServices(services).map((group) => (
                    <optgroup key={group.category} label={group.label}>
                      {group.services.map((s) => (
                        <option key={s.id} value={s.type}>
                          {s.label} — {formatNaira(s.basePriceNaira)}/{s.unit || "unit"}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
              )}
              {selectedService && (
                <p className="text-xs text-thread leading-relaxed mt-1">
                  {selectedService.description}
                </p>
              )}
              {selectedService?.minPriceNaira ? (
                <p className="font-mono text-[10px] uppercase tracking-[0.12em] text-thread mt-1">
                  Minimum order: {formatNaira(selectedService.minPriceNaira)}
                </p>
              ) : null}
              {selectedService &&
                ((selectedService.optionFields?.length ?? 0) > 0 ||
                  (selectedService.options?.length ?? 0) > 0) && (
                  <div className="mt-3 space-y-1">
                    <span className="font-mono text-[10px] uppercase tracking-[0.18em] text-thread">
                      Options
                    </span>
                    <OptionFieldsBlock
                      service={selectedService}
                      values={selectedOptions}
                      onChange={(next) => {
                        // Clear the error on the field being edited, keep the rest.
                        const changed = Object.keys(next).filter((k) => next[k] !== selectedOptions[k]);
                        setSelectedOptions(next);
                        if (changed.some((k) => optionErrors[k])) {
                          setOptionErrors((prev) => {
                            const rest = { ...prev };
                            for (const k of changed) delete rest[k];
                            return rest;
                          });
                        }
                      }}
                      variant={selectedVariant}
                      onVariantChange={setSelectedVariant}
                      errors={optionErrors}
                    />
                    <RequiredOptionsHint
                      missing={
                        selectedService.optionFields
                          ? missingRequiredOptionFields(
                              selectedService.optionFields,
                              selectedOptions,
                            )
                          : []
                      }
                    />
                  </div>
                )}
            </div>

            {/* Quantity */}
            <div className="space-y-2">
              <label htmlFor="quantity" className="font-mono text-[10px] uppercase tracking-[0.18em] text-thread">
                <span className="text-laser">02</span> Quantity
                {selectedService?.unit ? (
                  <span className="normal-case tracking-normal text-thread/70">
                    {" "}({selectedService.unit})
                  </span>
                ) : null}
              </label>
              <input
                id="quantity"
                type="number"
                min={1}
                value={quantity}
                onChange={(e) => setQuantity(Math.max(1, Math.floor(Number(e.target.value) || 1)))}
                className="w-full bg-bone border border-hairline px-4 py-3 text-sm text-ink focus:border-laser outline-none"
              />
            </div>

            {/* SLA */}
            <div className="space-y-2">
              <span className="font-mono text-[10px] uppercase tracking-[0.18em] text-thread">
                <span className="text-laser">03</span> Turnaround
              </span>
              <div className="grid grid-cols-2 gap-3">
                <button
                  type="button"
                  onClick={() => setSla("Standard")}
                  className={`text-left border px-4 py-3 transition-colors ${
                    sla === "Standard"
                      ? "border-laser bg-vellum"
                      : "border-hairline hover:border-ink/40"
                  }`}
                >
                  <p className="text-sm font-medium text-ink">Standard</p>
                  {selectedService?.standardLeadTime && (
                    <p className="font-mono text-[10px] uppercase tracking-[0.12em] text-thread mt-1">
                      {selectedService.standardLeadTime}
                    </p>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => selectedService?.allowExpress !== false && setSla("Express")}
                  disabled={selectedService?.allowExpress === false}
                  className={`text-left border px-4 py-3 transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
                    sla === "Express"
                      ? "border-laser bg-vellum"
                      : "border-hairline hover:border-ink/40"
                  }`}
                >
                  <p className="text-sm font-medium text-ink">Express</p>
                  {selectedService?.expressLeadTime ? (
                    <p className="font-mono text-[10px] uppercase tracking-[0.12em] text-thread mt-1">
                      {selectedService.expressLeadTime}
                    </p>
                  ) : (
                    <p className="font-mono text-[10px] uppercase tracking-[0.12em] text-thread/70 mt-1">
                      {selectedService?.allowExpress === false ? "Not available" : "Faster turnaround"}
                    </p>
                  )}
                </button>
              </div>
              {selectedService?.expressSurchargePct ? (
                <p className="font-mono text-[10px] uppercase tracking-[0.12em] text-thread mt-1">
                  Express pricing is based on your pickup time — closer pickups cost more.
                </p>
              ) : null}
            </div>

            {/* Pickup time */}
            <div className="space-y-2">
              <span className="font-mono text-[10px] uppercase tracking-[0.18em] text-thread">
                <span className="text-laser">04</span> Pickup date &amp; time{" "}
                <span className="text-laser">*</span>
              </span>
              <PickupDateTimePicker
                value={requestedPickupTime}
                onChange={setRequestedPickupTime}
              />
            </div>

            {/* Delivery */}
            <div className="space-y-2">
              <span className="font-mono text-[10px] uppercase tracking-[0.18em] text-thread">
                <span className="text-laser">05</span> Delivery{" "}
                <span className="normal-case tracking-normal text-thread/70">(optional)</span>
              </span>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                {DELIVERY_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => setDelivery(delivery === opt.value ? "" : opt.value)}
                    className={`text-left border px-3 py-2.5 transition-colors ${
                      delivery === opt.value
                        ? "border-laser bg-vellum"
                        : "border-hairline hover:border-ink/40"
                    }`}
                  >
                    <p className="text-sm font-medium text-ink">{opt.label}</p>
                    <p className="font-mono text-[10px] uppercase tracking-[0.12em] text-thread mt-1">
                      {opt.hint}
                    </p>
                  </button>
                ))}
              </div>
            </div>

            <button
              type="submit"
              disabled={quoteLoading || servicesLoading || !serviceType}
              className="inline-flex items-center gap-2 bg-ink text-bone text-sm font-medium px-7 py-3.5 hover:bg-laser hover:text-white transition-colors active:scale-[0.98] disabled:opacity-60 disabled:cursor-not-allowed"
            >
              {quoteLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
              {quoteLoading ? "Calculating…" : "Calculate price"}
            </button>

            {quoteError && (
              <div className="border-l-2 border-leather bg-vellum p-4 flex items-start gap-2 text-leather">
                <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
                <p className="text-sm">{quoteError}</p>
              </div>
            )}

            <p className="text-xs text-thread mt-4">
              Can&apos;t find your job?{" "}
              <button
                type="button"
                onClick={() => (onCustomQuote ? onCustomQuote() : onNavigate("order"))}
                className="text-laser hover:text-ink underline underline-offset-2 font-medium"
              >
                Request a custom quote
              </button>{" "}
              — cut my jeans, engrave wood, anything bespoke.
            </p>
          </form>
        </div>

        {/* Right — Result */}
        <div>
          {!searched && !quoteLoading && (
            <div className="bg-vellum border border-hairline p-6 space-y-4">
              <Coord>YOUR ESTIMATE</Coord>
              <p className="text-sm text-thread leading-relaxed">
                Choose a service, quantity, and turnaround on the left, then hit{" "}
                <span className="text-ink font-medium">Calculate price</span> for a
                line-by-line breakdown including delivery.
              </p>
            </div>
          )}

          {quoteLoading && (
            <div className="bg-vellum border border-hairline p-6 flex items-center gap-4">
              <Loader2 className="w-6 h-6 text-laser animate-spin" />
              <p className="text-sm text-thread">Calculating your estimate…</p>
            </div>
          )}

          {!quoteLoading && breakdown && (
            <div className="bg-vellum border border-hairline p-6">
              <Coord>ESTIMATE BREAKDOWN</Coord>

              {breakdown.serviceLabel && (
                <p className="text-sm font-display font-semibold text-ink mt-4 mb-4">
                  {breakdown.serviceLabel}
                </p>
              )}

              <div className="space-y-3 mt-4">
                {rows.map((r) => (
                  <div key={r.label} className="flex items-baseline justify-between gap-4 text-sm">
                    <span className="font-mono text-[10px] uppercase tracking-[0.12em] text-thread">
                      {r.label}
                    </span>
                    <span className="text-ink tnum text-right">
                      {r.muted
                        ? breakdown?.quantity ?? quantity
                        : formatNaira(r.value || 0)}
                    </span>
                  </div>
                ))}

                {/* The engine's own explanation of the price. Without it a
                    minimum-charge order reads as a total that does not match its
                    lines: "Custom Fabric Cutting" is ₦10,000 but bills ₦20,000,
                    and nothing on the page said why. */}
                {requestedPickupTime && (
                  <p className="pt-3 text-xs text-thread/70" data-testid="assumed-pickup">
                    Estimated for the pickup you selected:{' '}
                    <span className="text-thread">
                      {new Date(requestedPickupTime).toLocaleString('en-NG', {
                        weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', hour12: false,
                        timeZone: 'Africa/Lagos',
                      })}
                    </span>
                    . A sooner pickup costs more.
                  </p>
                )}

                {noteList(breakdown?.notes).length > 0 && (
                  <ul className="pt-3 space-y-1.5 border-t border-hairline" data-testid="quote-notes">
                    {noteList(breakdown?.notes).map((note) => (
                      <li key={note} className="text-xs text-thread leading-relaxed flex gap-2">
                        <span className="text-laser" aria-hidden="true">·</span>
                        <span>{note}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div className="w-full h-px bg-hairline my-5" />

              <div className="flex items-baseline justify-between gap-4">
                <span className="font-mono text-[10px] uppercase tracking-[0.18em] text-thread">
                  Estimated total
                </span>
                <span className="text-2xl sm:text-3xl font-display font-bold text-laser tnum">
                  {formatNaira(total ?? 0)}
                </span>
              </div>

              <div className="mt-6 pt-5 border-t border-hairline flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
                <p className="text-xs text-thread leading-relaxed">
                  This is an estimate. Place an order to proceed.
                </p>
                <button
                  onClick={() => onNavigate("order")}
                  className="inline-flex items-center gap-2 bg-laser text-white text-sm font-medium px-5 py-3 hover:bg-ink hover:text-bone transition-colors whitespace-nowrap"
                >
                  Place an order <ArrowRight className="w-4 h-4" />
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
