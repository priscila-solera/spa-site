import { useEffect, useState } from "react";
import Cal, { getCalApi } from "@calcom/embed-react";

const EVENT_OPEN = "open-cal-booking";
const NAMESPACE = "booking";
const ADDON_DURATION_MINS = 20; // each add-on adds this many minutes

type Addon = {
  id: string;
  title: string;
  slug: string;
  price: string;
  description?: string;
};

type TherapistOption = {
  id: string;
  name: string;
  calLink: string;
};

type Service = {
  id: string;
  title: string;
  description: string;
  image: string;
  imageAlt: string;
  order: number;
  calLink?: string;
  ctaLabel?: string;
  price?: string;
  duration?: string;
  addons?: Addon[];
  /** Si hay filas, el cliente elige terapeuta y se usa su calLink en Cal.com */
  therapistOptions?: TherapistOption[];
  category?: { title: string; order?: number };
};

/** One booked line: main service + optional add-ons + optional terapeuta */
type CartLine = {
  serviceId: string;
  addonIds: string[];
  therapistId?: string;
};

type Step = "service" | "addons" | "therapist" | "review" | "calendar";

interface Props {
  defaultCalLink?: string;
  services?: Service[];
}

function getServiceById(services: Service[], id: string) {
  return services.find((s) => s.id === id) || null;
}

function resolveCalLinkForLine(line: CartLine, services: Service[], fallback: string): string {
  const svc = getServiceById(services, line.serviceId);
  if (!svc) return fallback;
  const opts = svc.therapistOptions ?? [];
  if (line.therapistId && opts.length > 0) {
    const opt = opts.find((t) => t.id === line.therapistId);
    if (opt?.calLink) return opt.calLink.trim();
  }
  return (svc.calLink || fallback).trim();
}

/**
 * Cal.com (@calcom/embed-react) espera: usuario/evento (sin dominio).
 * Aceptamos URL completa (recomendado en Sanity), path con/sin / inicial, o solo usuario/evento.
 */
function toCalEmbedCalLink(raw: string): string {
  let t = raw.trim();
  const hadLeadingSlash = t.startsWith("/");
  t = t.replace(/^https?:\/\/(www\.)?(cal\.com|app\.cal\.com)\//i, "");
  const qi = t.indexOf("?");
  const pathOnly = qi === -1 ? t : t.slice(0, qi);
  const query = qi === -1 ? "" : t.slice(qi);
  const path = pathOnly.replace(/^\/+/, "").trim();
  const prefix = hadLeadingSlash && !raw.startsWith("http") ? "/" : "";
  return path ? `${prefix}${path}${query}` : t;
}

/** Replaces the trailing number in an appointment slug for the calculated duration.
 * "username/appointment-60", 40 → "username/appointment-100"
 * Falls back to original link if no appointment-N pattern is found.
 */
function adjustCalLinkDuration(calLink: string, extraMinutes: number): string {
  if (extraMinutes <= 0) return calLink;
  return calLink.replace(/(appointment-)(\d+)/, (_, prefix, num) => {
    const total = Math.ceil((parseInt(num, 10) + extraMinutes) / 10) * 10;
    return `${prefix}${total}`;
  });
}

/** Extracts the numeric duration from a service's cal link, e.g. "username/appointment-90" → 90.
 * Assumes all therapists for a service share the same base duration slug — uses first entry as representative.
 */
function extractBaseMinsFromService(svc: Service): number | null {
  const link = svc.therapistOptions?.[0]?.calLink ?? svc.calLink ?? '';
  const m = link.match(/appointment-(\d+)/);
  return m ? parseInt(m[1], 10) : null;
}

/** Formats minutes as "Xhr Ymin" or "Ymin". */
function formatMinutes(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m > 0 ? `${h} hr ${m} min` : `${h} hr`;
}

export default function CalBookingOverlay({
  defaultCalLink = "daniel-torres-calvo",
  services = [],
}: Props) {
  const [isOpen, setIsOpen] = useState(false);
  const [calLink, setCalLink] = useState(() => toCalEmbedCalLink(defaultCalLink));
  const [step, setStep] = useState<Step>("service");
  const [cart, setCart] = useState<CartLine[]>([]);
  const [selectedServiceId, setSelectedServiceId] = useState<string | null>(null);
  const [selectedAddons, setSelectedAddons] = useState<string[]>([]);
  const [selectedTherapistId, setSelectedTherapistId] = useState<string | null>(null);
  const [calLinkConflict, setCalLinkConflict] = useState<string | null>(null);

  // Category tabs
  const categories = Array.from(
    new Map(
      services
        .filter((s) => s.category?.title)
        .sort((a, b) => (a.category?.order ?? 999) - (b.category?.order ?? 999))
        .map((s) => [s.category!.title, s.category!])
    ).values()
  );
  const [selectedCategory, setSelectedCategory] = useState<string | null>(
    () => categories[0]?.title ?? null
  );

  const filteredServices = selectedCategory
    ? services.filter((s) => s.category?.title === selectedCategory)
    : services;

  useEffect(() => {
    (async function () {
      try {
        const api = await getCalApi({ namespace: NAMESPACE });
        if (api) {
          api("ui", {
            hideEventTypeDetails: false,
            theme: "auto",
            styles: { branding: { brandColor: "#b8956e" } },
          });
          // Conversión de Google Ads cuando Cal.com confirma la reserva (una por reserva).
          const reported = new Set<string>();
          const onBooked = (e: { detail?: { data?: { uid?: string; booking?: { uid?: string } } } }) => {
            const data = e?.detail?.data;
            const uid = data?.uid ?? data?.booking?.uid ?? "";
            if (uid && reported.has(uid)) return;
            if (uid) reported.add(uid);
            (window as unknown as { trackAdsConversion?: (kind: string, params?: object) => void })
              .trackAdsConversion?.("booking", uid ? { transaction_id: uid } : undefined);
          };
          api("on", { action: "bookingSuccessfulV2", callback: onBooked });
        }
      } catch {}
    })();
  }, []);

  /** Evita scroll de la página detrás del modal; el scroll queda dentro del panel */
  useEffect(() => {
    if (!isOpen) return;
    const html = document.documentElement;
    const body = document.body;
    const prevHtmlOverflow = html.style.overflow;
    const prevBodyOverflow = body.style.overflow;
    html.style.overflow = "hidden";
    body.style.overflow = "hidden";
    return () => {
      html.style.overflow = prevHtmlOverflow;
      body.style.overflow = prevBodyOverflow;
    };
  }, [isOpen]);

  useEffect(() => {
    const handler = (e: CustomEvent<{ calLink?: string; serviceId?: string }>) => {
      const linkRaw = e.detail?.calLink?.trim() || defaultCalLink;
      /** Mismo path que https://cal.com/… pero sin dominio ni / inicial */
      const link = toCalEmbedCalLink(linkRaw);
      const serviceId = e.detail?.serviceId || null;

      setCalLink(link);
      setSelectedServiceId(serviceId);
      setSelectedAddons([]);
      setSelectedTherapistId(null);
      setCalLinkConflict(null);
      setCart([]);
      setSelectedCategory(categories[0]?.title ?? null);

      const svc = serviceId ? getServiceById(services, serviceId) : null;
      const therapistCount = svc?.therapistOptions?.length ?? 0;

      /** Solo saltar al calendario si el servicio NO tiene terapeutas en Sanity (flujo corto legacy). */
      if (serviceId && link.includes("/") && therapistCount === 0) {
        setStep("calendar");
      } else if (serviceId && therapistCount > 0) {
        setStep("addons");
      } else {
        setStep("service");
      }

      setIsOpen(true);
    };
    window.addEventListener(EVENT_OPEN, handler as EventListener);
    return () => window.removeEventListener(EVENT_OPEN, handler as EventListener);
  }, [defaultCalLink, services]);

  const close = () => {
    setIsOpen(false);
    setStep("service");
    setCart([]);
    setSelectedServiceId(null);
    setSelectedAddons([]);
    setSelectedTherapistId(null);
    setCalLinkConflict(null);
  };

  const selectedService = selectedServiceId
    ? getServiceById(services, selectedServiceId)
    : null;

  const availableAddons = selectedService?.addons || [];

  const toggleAddon = (id: string) => {
    setSelectedAddons((current) =>
      current.includes(id) ? current.filter((x) => x !== id) : [...current, id]
    );
  };

  /** After add-ons: terapeuta (si aplica) o ir al resumen */
  const continueFromAddons = () => {
    if (!selectedServiceId) return;
    const svc = getServiceById(services, selectedServiceId);
    const opts = svc?.therapistOptions ?? [];
    if (opts.length > 1) {
      setSelectedTherapistId(null);
      setStep("therapist");
      return;
    }
    const therapistId = opts.length === 1 ? opts[0].id : undefined;
    setCart((c) => [...c, { serviceId: selectedServiceId, addonIds: [...selectedAddons], therapistId }]);
    setSelectedServiceId(null);
    setSelectedAddons([]);
    setStep("review");
  };

  const continueFromTherapist = () => {
    if (!selectedServiceId) return;
    const svc = getServiceById(services, selectedServiceId);
    const opts = svc?.therapistOptions ?? [];
    if (opts.length <= 1) return;
    if (!selectedTherapistId) return;
    setCart((c) => [
      ...c,
      {
        serviceId: selectedServiceId,
        addonIds: [...selectedAddons],
        therapistId: selectedTherapistId,
      },
    ]);
    setSelectedServiceId(null);
    setSelectedAddons([]);
    setSelectedTherapistId(null);
    setStep("review");
  };

  const addAnotherService = () => {
    setCalLinkConflict(null);
    setStep("service");
  };

  const removeCartLine = (index: number) => {
    setCart((c) => c.filter((_, i) => i !== index));
  };

  /** Si en resumen quitas todos los servicios, volver al paso 1 */
  useEffect(() => {
    if (!isOpen) return;
    if (step === "review" && cart.length === 0) {
      setStep("service");
      setSelectedServiceId(null);
      setSelectedAddons([]);
    }
  }, [isOpen, step, cart.length]);

  const handleBack = () => {
    if (step === "calendar") {
      if (cart.length > 0) {
        setStep("review");
      } else {
        setStep("service");
        setCalLink(toCalEmbedCalLink(defaultCalLink));
      }
      return;
    }
    if (step === "review") {
      if (cart.length === 0) {
        setStep("service");
        return;
      }
      const last = cart[cart.length - 1];
      setCart((c) => c.slice(0, -1));
      setSelectedServiceId(last.serviceId);
      setSelectedAddons([...last.addonIds]);
      const svc = getServiceById(services, last.serviceId);
      const opts = svc?.therapistOptions ?? [];
      if (opts.length > 1) {
        setSelectedTherapistId(last.therapistId ?? null);
        setStep("therapist");
      } else {
        setStep("addons");
      }
      return;
    }
    if (step === "therapist") {
      setStep("addons");
      return;
    }
    if (step === "addons") {
      setStep("service");
      setSelectedServiceId(null);
      setSelectedAddons([]);
      setSelectedTherapistId(null);
      return;
    }
    if (step === "service" && cart.length > 0) {
      setStep("review");
    }
  };

  const showHeaderBack =
    step === "calendar" ||
    step === "review" ||
    step === "addons" ||
    step === "therapist" ||
    (step === "service" && cart.length > 0);

  const goToCalendar = () => {
    if (cart.length === 0) return;
    setCalLinkConflict(null);

    const links = cart.map((line) => resolveCalLinkForLine(line, services, defaultCalLink));
    const normalized = links.map((l) => toCalEmbedCalLink(l).split("?")[0]);
    const unique = new Set(normalized);
    if (unique.size > 1) {
      setCalLinkConflict(
        "These services use different calendars. Please book them separately, or choose the same therapist for each service when available.",
      );
      return;
    }

    const parts = cart.map((line) => {
      const svc = getServiceById(services, line.serviceId);
      if (!svc) return "";
      const addons = (svc.addons || []).filter((a) => line.addonIds.includes(a.id));
      const addonBit =
        addons.length > 0
          ? ` + Add-ons: ${addons.map((a) => `${a.title} (${a.price})`).join(", ")}`
          : "";
      const therapist = line.therapistId
        ? (svc.therapistOptions ?? []).find((t) => t.id === line.therapistId)?.name
        : null;
      const who = therapist ? ` · ${therapist}` : "";
      return `${svc.title}${who}${addonBit}`;
    }).filter(Boolean);

    const finalNote = `[Appointment includes: ${parts.join(" | ")}]`;
    const rawBase = links[0].trim().split("?")[0];
    const basePath = toCalEmbedCalLink(rawBase);
    const totalExtraMinutes = cart.reduce((sum, line) => sum + line.addonIds.length * ADDON_DURATION_MINS, 0);
    const adjustedPath = adjustCalLinkDuration(basePath, totalExtraMinutes);
    const nextLink = `${adjustedPath}?notes=${encodeURIComponent(finalNote)}`;

    setCalLink(nextLink);
    setStep("calendar");
  };

  const embedPath = toCalEmbedCalLink(calLink).split("?")[0];
  const calConfig = embedPath.includes("/")
    ? { layout: "month_view" as const, useSlotsViewOnSmallScreen: "true" as const }
    : { layout: "column_view" as const, useSlotsViewOnSmallScreen: "false" as const };

  const stepNumber =
    step === "service"
      ? "1"
      : step === "addons" || step === "therapist"
        ? "2"
        : step === "review"
          ? "3"
          : "3";

  const stepTitle =
    step === "service"
      ? cart.length > 0
        ? "Add another service"
        : "Choose your main service"
      : step === "addons"
        ? "Add extra pampering"
        : step === "therapist"
          ? "Choose your therapist"
          : step === "review"
            ? "Review your appointment"
            : "";

  const renderLineBlock = (line: CartLine) => {
    const svc = getServiceById(services, line.serviceId);
    if (!svc) return null;
    const addons = (svc.addons || []).filter((a) => line.addonIds.includes(a.id));
    const therapistName = line.therapistId
      ? (svc.therapistOptions ?? []).find((t) => t.id === line.therapistId)?.name
      : null;
    const staffLine = therapistName
      ? `With ${therapistName} · Tamarindo`
      : "With any staff member · Tamarindo";
    const addonExtra = line.addonIds.length * ADDON_DURATION_MINS;
    const baseMins = extractBaseMinsFromService(svc);
    const totalMins =
      baseMins !== null && addonExtra > 0
        ? Math.ceil((baseMins + addonExtra) / 10) * 10
        : null;
    return (
      <div
        key={line.serviceId}
        className="mb-4 border-b border-beige-200/80 pb-4 last:mb-0 last:border-0 last:pb-0"
      >
        <div className="flex items-start justify-between gap-2">
          <p className="font-medium text-secondary">{svc.title}</p>
        </div>
        <p className="mt-1 text-xs text-beige-500">{staffLine}</p>
        <div className="mt-2 space-y-1 text-xs">
          {svc.duration && (
            <p>
              <span className="font-semibold text-secondary">Duration:</span>{" "}
              {totalMins !== null ? formatMinutes(totalMins) : svc.duration}
              {totalMins !== null && (
                <span className="ml-1 text-[#b8956e]">(+{addonExtra} min)</span>
              )}
            </p>
          )}
          {svc.price && (
            <p>
              <span className="font-semibold text-secondary">Price:</span> {svc.price}
            </p>
          )}
        </div>
        {addons.length > 0 && (
          <div className="mt-3 border-t border-beige-200/60 pt-2">
            <p className="text-[0.65rem] font-semibold uppercase tracking-[0.18em] text-beige-500">
              Add-ons
            </p>
            <ul className="mt-1 space-y-1 text-xs">
              {addons.map((a) => (
                <li key={a.id} className="flex items-center justify-between">
                  <span>{a.title}</span>
                  <span className="font-semibold">{a.price}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    );
  };

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-[9999] flex items-center justify-center overflow-y-auto overscroll-contain bg-black/40 p-3 backdrop-blur-md sm:p-4"
      aria-modal="true"
      role="dialog"
      aria-label="Reservar cita"
    >
      <div className="absolute inset-0" onClick={close} aria-hidden="true" />
      <div className="relative z-10 my-auto flex min-h-0 w-full max-w-5xl max-h-[min(90dvh,90vh)] flex-col overflow-hidden rounded-2xl border border-beige-200/90 bg-cream-50 shadow-2xl ring-1 ring-black/[0.06] sm:max-w-6xl">
        {/* Cabecera */}
        <div className="flex shrink-0 items-center gap-2 border-b border-beige-200/70 bg-gradient-to-r from-cream-100 to-beige-100/40 px-3 py-3 sm:px-5 sm:py-3.5">
          <div className="flex w-10 shrink-0 justify-start sm:w-11">
            {showHeaderBack ? (
              <button
                type="button"
                onClick={handleBack}
                className="rounded-full p-2 text-beige-600 transition-colors hover:bg-beige-200/60 hover:text-beige-800 focus:outline-none focus:ring-2 focus:ring-[#b8956e]/40"
                aria-label="Back · Atrás"
              >
                <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
                </svg>
              </button>
            ) : null}
          </div>
          <span className="min-w-0 flex-1 text-center font-serif text-base font-medium tracking-tight text-beige-700 sm:text-left sm:text-lg">
            {step === "calendar" ? "Select Date & Time" : "Schedule Your Appointment"}
          </span>
          <button
            type="button"
            onClick={close}
            className="shrink-0 rounded-full p-2 text-beige-600 transition-colors hover:bg-beige-200/60 hover:text-beige-800 focus:outline-none focus:ring-2 focus:ring-[#b8956e]/40"
            aria-label="Close · Cerrar"
          >
            <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>
        <div className="h-[2px] shrink-0 bg-gradient-to-r from-transparent via-[#b8956e]/60 to-transparent" aria-hidden="true" />

        {/* Contenido principal */}
        {step === "calendar" ? (
          <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden bg-white">
            <Cal
              key={toCalEmbedCalLink(calLink)}
              namespace={NAMESPACE}
              calLink={toCalEmbedCalLink(calLink)}
              style={{ width: "100%", overflow: "hidden" }}
              config={calConfig}
            />
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-white">
            <div className="grid min-h-0 flex-1 grid-cols-1 gap-px bg-beige-100/80 md:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
              {/* Columna izquierda */}
              <div className="flex min-h-0 flex-col overflow-hidden bg-white max-md:max-h-[50vh]">
                <div className="border-b border-beige-200/80 px-5 py-3">
                  <p className="text-xs font-semibold uppercase tracking-[0.22em] text-beige-500">
                    Step {stepNumber} of 3
                  </p>
                  <h2 className="mt-1 font-serif text-xl font-semibold tracking-tight text-secondary">{stepTitle}</h2>
                </div>

                {step === "service" && (
                  <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                    {/* Category tabs */}
                    {categories.length > 1 && (
                      <div className="shrink-0 overflow-x-auto border-b border-beige-200/80 px-5 py-2 [-webkit-overflow-scrolling:touch]">
                        <div className="flex gap-2 pb-1">
                          {categories.map((cat) => (
                            <button
                              key={cat.title}
                              type="button"
                              onClick={() => setSelectedCategory(cat.title)}
                              className={`shrink-0 rounded-full px-3 py-1.5 text-xs font-medium transition-colors ${
                                selectedCategory === cat.title
                                  ? "bg-secondary text-primary"
                                  : "border border-beige-200 text-beige-600 hover:border-secondary hover:text-secondary"
                              }`}
                            >
                              {cat.title}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                    {/* Filtered service list */}
                    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4 [-webkit-overflow-scrolling:touch]">
                      <ul className="divide-y divide-beige-200/80">
                        {filteredServices.map((service) => (
                          <li key={service.id}>
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedServiceId(service.id);
                                setStep("addons");
                              }}
                              className="flex w-full items-center justify-between gap-4 py-4 text-left transition-colors hover:bg-cream-50"
                            >
                              <div>
                                <p className="font-medium text-secondary">{service.title}</p>
                                {service.description && (
                                  <p className="mt-1 line-clamp-2 text-sm text-beige-500">{service.description}</p>
                                )}
                                <div className="mt-1 flex flex-wrap gap-3 text-xs text-beige-500">
                                  {service.duration && <span>{service.duration}</span>}
                                  {service.price && (
                                    <span className="font-semibold text-secondary">{service.price}</span>
                                  )}
                                </div>
                              </div>
                              <span
                                className="ml-2 inline-flex h-6 w-6 items-center justify-center rounded-full border border-beige-300 text-xs text-secondary"
                                aria-hidden="true"
                              >
                                &gt;
                              </span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    </div>
                  </div>
                )}

                {step === "addons" && (
                  <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4 [-webkit-overflow-scrolling:touch]">
                    {availableAddons.length > 0 ? (
                      <>
                        <p className="mb-3 text-sm text-beige-500">
                          Enhance your experience with any of these add-ons:
                        </p>
                        <ul className="space-y-2">
                          {availableAddons.map((addon) => {
                            const isActive = selectedAddons.includes(addon.id);
                            return (
                              <li key={addon.id}>
                                <button
                                  type="button"
                                  onClick={() => toggleAddon(addon.id)}
                                  className={`flex w-full items-center justify-between rounded-xl border px-4 py-3 text-left text-sm transition-colors ${isActive ? "border-secondary bg-secondary/5 text-secondary" : "border-beige-200 bg-white text-secondary"}`}
                                >
                                  <span>{addon.title}</span>
                                  <span className="flex items-center gap-3">
                                    <span className="text-xs font-semibold text-secondary">{addon.price}</span>
                                    <span
                                      className={`inline-flex h-5 w-5 items-center justify-center rounded-full border text-[0.65rem] ${isActive ? "border-secondary bg-secondary text-primary" : "border-beige-300 text-beige-500"}`}
                                      aria-hidden="true"
                                    >
                                      {isActive ? "✓" : "+"}
                                    </span>
                                  </span>
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      </>
                    ) : (
                      <p className="text-sm text-beige-500">No add-ons available for this service.</p>
                    )}
                    <div className="mt-6 flex flex-wrap items-center justify-between gap-3">
                      <button
                        type="button"
                        onClick={() => setStep("service")}
                        className="text-xs font-medium text-beige-500 underline-offset-2 hover:underline"
                      >
                        Back to services
                      </button>
                      <button
                        type="button"
                        onClick={continueFromAddons}
                        disabled={!selectedServiceId}
                        className="inline-flex items-center justify-center rounded-full bg-secondary px-5 py-2.5 text-sm font-medium text-primary shadow-sm transition-colors hover:bg-secondary/90 disabled:opacity-50"
                      >
                        Continue
                      </button>
                    </div>
                  </div>
                )}

                {step === "therapist" && selectedService && (
                  <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4 [-webkit-overflow-scrolling:touch]">
                    <p className="mb-3 text-sm text-beige-500">
                      Select who you would like for this appointment:
                    </p>
                    <ul className="space-y-2">
                      {(selectedService.therapistOptions ?? []).map((t) => {
                        const isActive = selectedTherapistId === t.id;
                        return (
                          <li key={t.id}>
                            <button
                              type="button"
                              onClick={() => setSelectedTherapistId(t.id)}
                              className={`flex w-full items-center justify-between rounded-xl border px-4 py-3 text-left text-sm transition-colors ${isActive ? "border-secondary bg-secondary/5 text-secondary" : "border-beige-200 bg-white text-secondary"}`}
                            >
                              <span>{t.name}</span>
                              <span
                                className={`inline-flex h-5 w-5 items-center justify-center rounded-full border text-[0.65rem] ${isActive ? "border-secondary bg-secondary text-primary" : "border-beige-300 text-beige-500"}`}
                                aria-hidden="true"
                              >
                                {isActive ? "✓" : ""}
                              </span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                    <div className="mt-6 flex flex-wrap items-center justify-between gap-3">
                      <button
                        type="button"
                        onClick={() => setStep("addons")}
                        className="text-xs font-medium text-beige-500 underline-offset-2 hover:underline"
                      >
                        Back to add-ons
                      </button>
                      <button
                        type="button"
                        onClick={continueFromTherapist}
                        disabled={!selectedTherapistId}
                        className="inline-flex items-center justify-center rounded-full bg-secondary px-5 py-2.5 text-sm font-medium text-primary shadow-sm transition-colors hover:bg-secondary/90 disabled:opacity-50"
                      >
                        Continue
                      </button>
                    </div>
                  </div>
                )}

                {step === "review" && (
                  <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4 [-webkit-overflow-scrolling:touch]">
                      <p className="mb-4 text-sm text-beige-600">
                        Review your selection and pick your time.
                      </p>
                      <ul className="space-y-3">
                        {cart.map((line, i) => {
                          const svc = getServiceById(services, line.serviceId);
                          if (!svc) return null;
                          return (
                            <li
                              key={line.serviceId}
                              className="flex items-center justify-between gap-3 rounded-xl border border-beige-200/90 bg-cream-50/50 px-4 py-3 text-sm"
                            >
                              <div>
                                <p className="font-medium text-secondary">{svc.title}</p>
                                {line.therapistId ? (
                                  <p className="mt-0.5 text-xs text-beige-500">
                                    {(svc.therapistOptions ?? []).find((t) => t.id === line.therapistId)?.name ||
                                      "Therapist"}
                                  </p>
                                ) : null}
                                {line.addonIds.length > 0 && (
                                  <p className="mt-0.5 text-xs text-beige-500">
                                    {line.addonIds.length} add-on{line.addonIds.length > 1 ? "s" : ""}
                                  </p>
                                )}
                              </div>
                              <button
                                type="button"
                                onClick={() => removeCartLine(i)}
                                className="shrink-0 text-xs font-medium text-beige-500 underline-offset-2 hover:text-secondary hover:underline"
                              >
                                Remove
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  </div>
                )}
              </div>

              {/* Columna derecha: resumen */}
              <div className="flex min-h-0 flex-col overflow-hidden bg-cream-50/80 max-md:max-h-[40vh]">
                <div className="border-b border-beige-200/70 px-5 py-3">
                  <p className="text-xs font-semibold uppercase tracking-[0.22em] text-beige-500">
                    Appointment Summary
                  </p>
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4 text-sm text-beige-600 [-webkit-overflow-scrolling:touch]">
                  {cart.length === 0 && !selectedService && (
                    <p className="text-xs text-beige-500">
                      Select a service on the left to see your appointment summary here.
                    </p>
                  )}
                  {cart.map((line) => renderLineBlock(line))}
                  {(step === "addons" || step === "therapist") && selectedService && (
                    <div className="mt-2 rounded-xl border border-dashed border-[#b8956e]/50 bg-white/60 p-3">
                      <p className="text-[0.65rem] font-semibold uppercase tracking-[0.18em] text-[#b8956e]">
                        Adding now
                      </p>
                      <p className="mt-1 font-medium text-secondary">{selectedService.title}</p>
                      <div className="mt-2 space-y-1 text-xs">
                        {selectedService.duration && (() => {
                          const baseMins = extractBaseMinsFromService(selectedService);
                          const addonExtra = selectedAddons.length * ADDON_DURATION_MINS;
                          const totalMins =
                            baseMins !== null && addonExtra > 0
                              ? Math.ceil((baseMins + addonExtra) / 10) * 10
                              : null;
                          return (
                            <p>
                              <span className="font-semibold text-secondary">Duration:</span>{" "}
                              {totalMins !== null
                                ? formatMinutes(totalMins)
                                : selectedService.duration}
                              {addonExtra > 0 && (
                                <span className="ml-1 text-[#b8956e]">
                                  {totalMins !== null ? `(+${addonExtra} min)` : `(+${addonExtra} min with add-ons)`}
                                </span>
                              )}
                            </p>
                          );
                        })()}
                        {selectedService.price && (
                          <p>
                            <span className="font-semibold text-secondary">Base price:</span>{" "}
                            {selectedService.price}
                          </p>
                        )}
                      </div>
                      <div className="mt-3 border-t border-beige-200/80 pt-2">
                        <p className="text-[0.65rem] font-semibold uppercase tracking-[0.18em] text-beige-500">
                          Add-ons
                        </p>
                        {selectedAddons.length === 0 ? (
                          <p className="mt-1 text-xs text-beige-500">None selected yet.</p>
                        ) : (
                          <ul className="mt-1 space-y-1 text-xs">
                            {selectedAddons.map((id) => {
                              const addon = availableAddons.find((a) => a.id === id);
                              if (!addon) return null;
                              return (
                                <li key={id} className="flex items-center justify-between">
                                  <span>{addon.title}</span>
                                  <span className="font-semibold">{addon.price}</span>
                                </li>
                              );
                            })}
                          </ul>
                        )}
                      </div>
                    </div>
                  )}
                </div>
                <div className="shrink-0 border-t border-beige-200/80 px-5 py-3">
                  {step === "review" ? (
                    <div className="flex flex-col gap-3">
                      {calLinkConflict ? (
                        <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-center text-xs text-amber-900">
                          {calLinkConflict}
                        </p>
                      ) : null}
                      <button
                        type="button"
                        onClick={goToCalendar}
                        disabled={cart.length === 0}
                        className="inline-flex w-full items-center justify-center rounded-full bg-secondary px-5 py-3 text-sm font-medium text-primary shadow-sm transition-colors hover:bg-secondary/90 disabled:opacity-50"
                      >
                        Schedule appointment
                      </button>
                    </div>
                  ) : (
                    <p className="text-center text-xs text-beige-500">
                      Continue to review and pick your time.
                    </p>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
