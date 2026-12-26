import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { ArrowRight, CaretDown, CoatHanger, LinkSimple, TShirt, UploadSimple, X } from "@phosphor-icons/react";
import { OptimizedImage } from "./OptimizedImage.jsx";
import { imageVersion } from "./image-versions.mjs";
import { prepareShoppingImage } from "./shopping-image.mjs";
import { uiErrorMessage } from "./ui-error.mjs";
import "./shopping-view.css";

const EMPTY_ITEMS = [];
const VERDICTS = {
  "good-addition": "A good addition",
  consider: "Worth considering",
  skip: "Little practical wardrobe value",
  unclear: "A closer look is needed",
};

async function request(path, options = {}) {
  const response = await fetch(path, {
    cache: "no-store",
    ...options,
    headers: options.body ? { "Content-Type": "application/json", ...options.headers } : options.headers,
  });
  let value = null;
  let unreadable = false;
  try { value = await response.json(); }
  catch { unreadable = true; }
  if (!response.ok) {
    const errorValue = value && typeof value === "object" ? value.error : undefined;
    throw new Error(typeof errorValue === "string" ? errorValue : errorValue?.message || "The check couldn't be completed. Please try again.");
  }
  if (unreadable || !value || typeof value !== "object") {
    throw new Error("The response couldn't be read. Please try again.");
  }
  return value;
}

function setupMessage(config) {
  if (!config) return "Shopping settings couldn't be loaded. Refresh to try again.";
  if (!config.hasApiKey) return "Shopping checks aren't connected yet. The AI connection needs to be set up before you can continue.";
  if (!config.hasModelReference || !config.modelReferences?.length) return "A model reference photo is needed before you can check a piece. Add one to your wardrobe setup, then try again.";
  if (!config.ready) return "Shopping checks aren't available right now. Please try again shortly.";
  return "";
}

function Photo({ src, alt, className = "", sizes = "(max-width: 580px) 33vw, 160px" }) {
  const [failedSource, setFailedSource] = useState(null);
  if (!src || failedSource === src) return <div className={`shopping-photo-fallback ${className}`} role="img" aria-label={alt || "Reference photo unavailable"}>Photo unavailable</div>;
  return <OptimizedImage src={src} alt={alt} className={className} onError={() => setFailedSource(src)} sizes={sizes} />;
}

function WardrobeGaps({ wardrobeItems, fingerprint, itemsById, loading, wardrobeError, config, configLoading, configError, analyzing, onBusyChange }) {
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const controller = useRef(null);
  const latestFingerprint = useRef(fingerprint);
  latestFingerprint.current = fingerprint;
  const id = useId();
  const stale = result && result.fingerprint !== fingerprint;
  const problem = wardrobeError ? "Your wardrobe couldn't be loaded. Reload to try again."
    : !loading && wardrobeItems.length < 3 ? "Add at least three pieces to your wardrobe to find useful gaps."
    : !configLoading && (configError || !config?.hasApiKey) ? "Shopping suggestions aren't available right now. Refresh Shopping settings below to try again." : "";

  useEffect(() => {
    // An inventory edit invalidates any in-flight comparison, including changes
    // made in the Wardrobe tab while Shopping remains mounted but hidden.
    controller.current?.abort();
    controller.current = null;
    setBusy(false);
    setError("");
    onBusyChange(false);
    return () => { controller.current?.abort(); controller.current = null; };
  }, [fingerprint, onBusyChange]);

  const findGaps = async () => {
    if (controller.current || busy || analyzing || loading || configLoading || problem) return;
    const requestController = new AbortController();
    controller.current = requestController;
    const submitted = fingerprint;
    setBusy(true);
    onBusyChange(true);
    setError("");
    try {
      const value = await request("/api/shopping/gaps", {
        method: "POST", signal: requestController.signal,
        body: JSON.stringify({ wardrobeItems }),
      });
      if (!Array.isArray(value.suggestions) || value.suggestions.length > 3 || typeof value.summary !== "string"
        || value.suggestions.some((suggestion) => !suggestion || ["name", "reason", "styleNotes"].some((key) => typeof suggestion[key] !== "string")
          || !Array.isArray(suggestion.itemIds) || !suggestion.itemIds.length || suggestion.itemIds.some((itemId) => !itemsById.has(itemId)))) {
        throw new Error("The suggestions were incomplete. Please try again.");
      }
      if (!requestController.signal.aborted && latestFingerprint.current === submitted) setResult({ ...value, fingerprint: submitted });
    } catch (failure) {
      if (!requestController.signal.aborted) setError(failure.message);
    } finally {
      if (controller.current === requestController) {
        controller.current = null;
        setBusy(false);
        onBusyChange(false);
      }
    }
  };

  return <section className="shopping-gaps" aria-labelledby={`${id}-title`}>
    <details>
      <summary className="shopping-gaps-toggle"><h2 id={`${id}-title`}>What’s missing?</h2><CaretDown size={18} aria-hidden="true" /></summary>
      <div className="shopping-gaps-content">
    <div className="shopping-gaps-heading">
      <p>Up to three thoughtful additions to make more of what you own.</p>
      <button type="button" className="shopping-secondary" onClick={findGaps} disabled={busy || analyzing || loading || configLoading || !!problem}>
        {busy ? "Finding the gaps…" : result ? "Refresh suggestions" : "Find my gaps"}<ArrowRight size={16} aria-hidden="true" />
      </button>
    </div>
    {problem ? <p className="shopping-small">{problem}</p> : null}
    {!result && !problem && !busy ? <p className="shopping-small shopping-gaps-disclosure">Uses AI to compare your saved wardrobe photos and details. Nothing to upload.</p> : null}
    {busy ? <div className="shopping-gaps-progress" role="status"><div className="shopping-progress-line" aria-hidden="true" /><p className="shopping-small">Looking for useful new combinations and checking for similar pieces. This can take a minute.</p></div> : null}
    {error ? <p className="shopping-error" role="alert">{uiErrorMessage(error)}</p> : null}
    {stale ? <p className="shopping-small" role="status">Your wardrobe has changed. Refresh suggestions for an updated shortlist.</p> : null}
    {result && !stale && !loading && !wardrobeError ? <div aria-live="polite">
      <p className="shopping-gaps-summary">{result.summary}</p>
      <div className="shopping-gap-grid">{result.suggestions.map((suggestion, index) => <article className="shopping-gap" key={index}>
        <span className="shopping-gap-number" aria-hidden="true">0{index + 1}</span>
        <h3>{suggestion.name}</h3>
        <p>{suggestion.reason}</p>
        <h4>How to wear it</h4><p>{suggestion.styleNotes}</p>
        <div className="shopping-gap-pieces">{suggestion.itemIds.map((itemId) => {
          const item = itemsById.get(itemId);
          return <figure key={itemId}><Photo src={item?.thumbnail || item?.image} alt="" sizes="64px" /><figcaption>{item?.name || "Wardrobe piece"}</figcaption></figure>;
        })}</div>
      </article>)}</div>
      <p className="shopping-small shopping-gaps-footnote">Based on {result.wardrobeCount} saved pieces. A starting point, not a shopping list you need to complete.</p>
    </div> : null}
      </div>
    </details>
  </section>;
}

function VisualOverlap({ comparison, itemsById }) {
  if (!comparison) return null;
  if (comparison.state !== "checked" || !Array.isArray(comparison.matches)) return null;
  const labels = {
    silhouette: { similar: "Similar silhouette", different: "Different silhouette", unclear: "Silhouette unclear" },
    colour: { similar: "Similar colour/pattern", different: "Different colour/pattern", unclear: "Colour/pattern unclear" },
    styling: { similar: "Similar styling possibilities", different: "Different styling possibilities", unclear: "Styling possibilities unclear" },
  };
  return <div className="shopping-overlap">
    <p className="shopping-small shopping-overlap-note">Individual photos checked for {comparison.matches.length} shortlisted {comparison.matches.length === 1 ? "piece" : "pieces"}. Other pieces haven’t been compared individually. Styling possibilities are suggestions to consider.</p>
    <div className="shopping-overlap-matches">{comparison.matches.map(match => {
      const { itemId } = match;
      const item = itemsById.get(itemId);
      if (!item) return null;
      return <figure className="shopping-overlap-match" key={itemId}>
        <Photo src={item.thumbnail || item.image} alt={item.name || "Owned garment"} />
        <figcaption><span className="shopping-overlap-name">{item.name || "Owned garment"}</span>{Object.entries(labels).map(([axis, values]) => <span key={axis} className="shopping-overlap-status">{values[match[axis]] || values.unclear}</span>)}</figcaption>
      </figure>;
    })}</div>
    {comparison.matches.some(match => [match.silhouette, match.colour, match.styling].includes("unclear")) ? <p className="shopping-small shopping-overlap-note">Unclear means the images don’t support a confident comparison on that detail.</p> : null}
  </div>;
}

function Assessment({ result, itemsById, headingRef, titleId }) {
  const { assessment, context } = result;
  const pairings = Array.isArray(assessment.pairings) ? assessment.pairings : [];
  const watchOuts = Array.isArray(assessment.watchOuts) ? assessment.watchOuts : [];
  return <section className="shopping-assessment" aria-labelledby={titleId}>
    <header className="shopping-assessment-heading">
      <p className="shopping-eyebrow">{assessment.itemName || "Your potential addition"}</p>
      <h2 id={titleId} ref={headingRef} tabIndex={-1}>{VERDICTS[assessment.verdict] || VERDICTS.unclear}</h2>
      <p className="shopping-assessment-summary">{assessment.summary}</p>
      {result.shoppingDecision?.state === "unavailable" ? <p className="shopping-small shopping-decision-note" role="status">The recommendation check couldn’t finish. This assessment stays uncertain.</p> : result.shoppingDecision?.state === "unclear" ? <p className="shopping-small shopping-decision-note" role="status">The photos and context don’t support a confident recommendation yet.</p> : null}
      {context ? <p className="shopping-small shopping-assessment-context">Compared with {context.wardrobeCount} {context.wardrobeCount === 1 ? "wardrobe piece" : "wardrobe pieces"}{context.modelReferenceLabel ? ` and ${context.modelReferenceLabel}` : ""}.</p> : null}
    </header>
    <div className="shopping-assessment-details">
      {[
        ["With your reference", assessment.personalFit],
        ["In your wardrobe", assessment.wardrobeFit],
        ["Anything similar?", assessment.overlap],
      ].map(([label, description]) => description ? <section key={label} className="shopping-assessment-point"><h3>{label}</h3><p>{description}</p>{label === "Anything similar?" ? <VisualOverlap comparison={result.visualOverlap} itemsById={itemsById} /> : null}</section> : null)}
    </div>
    {watchOuts.length ? <section className="shopping-watch-outs"><h3>Before you decide</h3><ul>{watchOuts.map((point, index) => <li key={index}>{point}</li>)}</ul></section> : null}
    {pairings.length ? <section className="shopping-pairings" aria-label="Ways to wear it with your wardrobe">
      <h3>Wear it with what you own</h3>
      <div className="shopping-pairing-grid">{pairings.map((pairing, index) => <div className="shopping-pairing" key={index}>
        <div className="shopping-pairing-pieces">{(pairing.itemIds || []).map((id) => {
          const item = itemsById.get(id);
          return <figure key={id}>
            {item ? <Photo src={item.thumbnail || item.image} alt={item.name || "Wardrobe piece"} /> : <div className="shopping-photo-fallback">Piece unavailable</div>}
            <figcaption>{item?.name || "No longer in your wardrobe"}</figcaption>
          </figure>;
        })}</div>
        <p>{pairing.reason}</p>
      </div>)}</div>
    </section> : null}
  </section>;
}

export function ShoppingView({ items = EMPTY_ITEMS, loading = false, wardrobeError = "", active = true, onAddToWardrobe }) {
  const [config, setConfig] = useState(null);
  const [configLoading, setConfigLoading] = useState(true);
  const [configError, setConfigError] = useState("");
  const [modelReferenceId, setModelReferenceId] = useState("");
  const [prepared, setPrepared] = useState(null);
  const [preparing, setPreparing] = useState(false);
  const [websiteUrl, setWebsiteUrl] = useState("");
  const [importing, setImporting] = useState(false);
  const [imageError, setImageError] = useState("");
  const [dragging, setDragging] = useState(false);
  const [notes, setNotes] = useState("");
  const [analyzing, setAnalyzing] = useState(false);
  const [findingGaps, setFindingGaps] = useState(false);
  const [analysisError, setAnalysisError] = useState("");
  const [result, setResult] = useState(null);
  const [tryOn, setTryOn] = useState(null);
  const [tryingOn, setTryingOn] = useState(false);
  const [tryOnError, setTryOnError] = useState("");
  const tryOnController = useRef(null);
  const fileInput = useRef(null);
  const resultHeading = useRef(null);
  const mounted = useRef(false);
  const isActive = useRef(active);
  const prepareVersion = useRef(0);
  const analysisVersion = useRef(0);
  const comparedWardrobe = useRef(null);
  const configController = useRef(null);
  const analysisController = useRef(null);
  const importController = useRef(null);
  const submitting = useRef(false);
  const dragDepth = useRef(0);
  const focusImageChooser = useRef(false);
  const chooseImageButton = useRef(null);
  const id = useId();
  isActive.current = active;

  const references = config?.modelReferences || [];
  const selectedReference = references.find((reference) => reference.id === modelReferenceId);
  const itemsById = useMemo(() => new Map(items.map((item) => [item.id, item])), [items]);
  const wardrobeItems = useMemo(() => items.map(({ id: itemId, name, part, color, secondaryColor, tags }) => ({
    id: itemId,
    name: typeof name === "string" ? name.slice(0, 120) : "",
    part,
    color: typeof color === "string" ? color.slice(0, 20) : null,
    secondaryColor: typeof secondaryColor === "string" ? secondaryColor.slice(0, 20) : null,
    tags: Array.isArray(tags) ? tags.filter((tag) => typeof tag === "string").slice(0, 12).map((tag) => tag.slice(0, 40)) : [],
  })), [items]);
  const wardrobeFingerprint = useMemo(() => JSON.stringify(items.map((item, index) => ({
    ...wardrobeItems[index],
    image: typeof item.image === "string" ? item.image : "",
    imageVersion: (typeof item.imageVersions?.image === "string" && item.imageVersions.image)
      || (typeof item.image === "string" ? imageVersion(item.image) : "")
      || "",
  }))), [items, wardrobeItems]);
  const latestWardrobe = useRef(wardrobeFingerprint);
  latestWardrobe.current = wardrobeFingerprint;
  const setupProblem = configLoading ? "" : configError ? uiErrorMessage(configError) : setupMessage(config);
  const wardrobeProblem = wardrobeError ? "Your wardrobe couldn't be loaded. Reload the page to try again." : !loading && !items.length ? "Add a few pieces in the Wardrobe tab first so this check can compare with what you own." : "";
  // A preview belongs to one exact candidate (image and product identity) and
  // reference, and is never saved. Replacing a reference keeps its ID, so
  // identify it by its versioned image as well.
  const referenceVersion = selectedReference ? `${selectedReference.id}:${selectedReference.imageUrl}` : "";
  const latestReference = useRef(referenceVersion);
  latestReference.current = referenceVersion;
  const tryOnKey = prepared
    ? JSON.stringify([prepared.dataUrl, prepared.websiteSource?.name || "", prepared.websiteSource?.url || ""])
    : "";
  const activeTryOn = tryOn && prepared && tryOn.candidateKey === tryOnKey && tryOn.referenceVersion === referenceVersion ? tryOn : null;
  const activeResult = result && result.referenceVersion === referenceVersion ? result : null;
  const canTryOn = !findingGaps && !!prepared && !preparing && !importing && !analyzing && !tryingOn && !configLoading && !!config?.hasApiKey && !!selectedReference;
  const canAnalyze = !findingGaps && !tryingOn && !!prepared && !preparing && !importing && !analyzing && !configLoading && !setupProblem && !loading && !wardrobeProblem && !!selectedReference;

  const refreshConfig = useCallback(async () => {
    configController.current?.abort();
    const controller = new AbortController();
    configController.current = controller;
    setConfigLoading(true);
    setConfigError("");
    try {
      const next = await request("/api/shopping/config", { signal: controller.signal });
      if (!mounted.current || controller.signal.aborted) return;
      setConfig(next);
      setModelReferenceId((current) => current || next.modelReferences?.[0]?.id || "");
    } catch (error) {
      if (mounted.current && !controller.signal.aborted) setConfigError(error.message);
    } finally {
      if (mounted.current && !controller.signal.aborted) setConfigLoading(false);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void refreshConfig();
    return () => {
      mounted.current = false;
      prepareVersion.current += 1;
      analysisVersion.current += 1;
      configController.current?.abort();
      analysisController.current?.abort();
      importController.current?.abort();
      submitting.current = false;
    };
  }, [refreshConfig]);

  const clearAnalysis = useCallback(() => {
    analysisVersion.current += 1;
    analysisController.current?.abort();
    submitting.current = false;
    setAnalyzing(false);
    setAnalysisError("");
    setResult(null);
    comparedWardrobe.current = null;
  }, []);

  const chooseFile = useCallback(async (file) => {
    if (!file || submitting.current) return;
    const version = ++prepareVersion.current;
    importController.current?.abort();
    importController.current = null;
    setImporting(false);
    clearAnalysis();
    setPrepared(null);
    setImageError("");
    setPreparing(true);
    try {
      const image = await prepareShoppingImage(file);
      // Keep the original file: a wardrobe import prepares its own, larger copy.
      if (mounted.current && version === prepareVersion.current) setPrepared({ ...image, file });
    } catch (error) {
      if (mounted.current && version === prepareVersion.current) setImageError(error.message || "This image couldn't be opened. Try another photo.");
    } finally {
      if (mounted.current && version === prepareVersion.current) setPreparing(false);
    }
  }, [clearAnalysis]);

  const cancelImport = () => {
    prepareVersion.current += 1;
    importController.current?.abort();
    importController.current = null;
    setImporting(false);
    setImageError("");
  };

  const importWebsite = async () => {
    if (submitting.current || findingGaps || tryingOn || importController.current || !websiteUrl.trim()) return;
    let url;
    try {
      url = new URL(websiteUrl.trim());
      if (!["https:", "http:"].includes(url.protocol)) throw new Error("Invalid protocol");
    } catch {
      setImageError("Enter a complete product link beginning with https:// or http://.");
      return;
    }
    const version = ++prepareVersion.current;
    const controller = new AbortController();
    importController.current = controller;
    setPreparing(false);
    setImporting(true);
    setImageError("");
    try {
      const value = await request("/api/shopping/import-website", {
        method: "POST", signal: controller.signal,
        body: JSON.stringify({ websiteUrl: url.href }),
      });
      const source = value.websiteSource;
      let sourceUrl;
      try { sourceUrl = new URL(source?.url); } catch { /* handled below */ }
      if (typeof value.imageDataUrl !== "string" || !value.imageDataUrl.startsWith("data:image/jpeg;base64,")
        || typeof value.name !== "string" || !value.name.trim() || source?.type !== "website"
        || typeof source.name !== "string" || !source.name.trim() || !sourceUrl
        || !["https:", "http:"].includes(sourceUrl.protocol)
        || ["brand", "material", "color", "description", "category", "sku", "imageUrl"].some(key => source[key] != null && typeof source[key] !== "string")) {
        throw new Error("The product import was incomplete. Try the link again or upload a photo.");
      }
      if (!mounted.current || controller.signal.aborted || version !== prepareVersion.current) return;
      clearAnalysis();
      setPrepared({ dataUrl: value.imageDataUrl, name: value.name, websiteSource: source });
    } catch (error) {
      if (mounted.current && !controller.signal.aborted && version === prepareVersion.current) {
        setImageError(error.message || "This product link couldn't be imported. Try another link or upload a photo.");
      }
    } finally {
      if (mounted.current && importController.current === controller) {
        importController.current = null;
        setImporting(false);
      }
    }
  };

  const acceptFiles = useCallback((files) => {
    if (submitting.current) return;
    if (files.length > 1) {
      setImageError("Choose one image at a time so it's clear which piece to check.");
      return;
    }
    if (files.length) void chooseFile(files[0]);
  }, [chooseFile]);

  useEffect(() => {
    if (!active) {
      dragDepth.current = 0;
      setDragging(false);
      return;
    }
    const paste = (event) => {
      const target = event.target;
      if (target instanceof Element && target.closest('input, textarea, [contenteditable]:not([contenteditable="false"])')) return;
      const files = [...(event.clipboardData?.files || [])];
      if (!files.length) return;
      event.preventDefault();
      acceptFiles(files);
    };
    window.addEventListener("paste", paste);
    return () => window.removeEventListener("paste", paste);
  }, [active, acceptFiles]);

  const removeImage = () => {
    if (submitting.current) return;
    focusImageChooser.current = true;
    prepareVersion.current += 1;
    importController.current?.abort();
    importController.current = null;
    setImporting(false);
    clearAnalysis();
    setPrepared(null);
    setPreparing(false);
    setImageError("");
    if (fileInput.current) fileInput.current.value = "";
  };

  useEffect(() => {
    if (focusImageChooser.current && !prepared && !preparing) {
      focusImageChooser.current = false;
      if (isActive.current) chooseImageButton.current?.focus();
    }
  }, [prepared, preparing]);

  useEffect(() => {
    if (comparedWardrobe.current !== null && comparedWardrobe.current !== wardrobeFingerprint) {
      setResult(null);
      setAnalysisError("Your wardrobe has changed. Check this piece again for an updated comparison.");
    }
  }, [wardrobeFingerprint]);

  useEffect(() => {
    // A new candidate or reference makes an in-flight preview stale.
    tryOnController.current?.abort();
    tryOnController.current = null;
    setTryingOn(false);
    setTryOnError("");
  }, [tryOnKey, referenceVersion]);
  useEffect(() => {
    setResult((current) => {
      if (current && current.referenceVersion !== referenceVersion) {
        comparedWardrobe.current = null;
        return null;
      }
      return current;
    });
  }, [referenceVersion]);
  useEffect(() => () => tryOnController.current?.abort(), []);

  const runTryOn = async () => {
    if (!canTryOn) return;
    const controller = new AbortController();
    tryOnController.current = controller;
    const image = prepared.dataUrl;
    const submittedCandidateKey = tryOnKey;
    const submittedReference = referenceVersion;
    setTryingOn(true);
    setTryOnError("");
    try {
      const value = await request("/api/shopping/try-on", {
        method: "POST",
        signal: controller.signal,
        body: JSON.stringify({
          image,
          modelReferenceId,
          modelReferenceVersion: selectedReference.imageUrl,
          ...(prepared.websiteSource ? { websiteSource: prepared.websiteSource } : {}),
        }),
      });
      if (typeof value.imageDataUrl !== "string" || !value.imageDataUrl.startsWith("data:image/jpeg;base64,")) throw new Error("The preview was incomplete. Please try again.");
      if (mounted.current && !controller.signal.aborted) setTryOn({ dataUrl: value.imageDataUrl, candidateKey: submittedCandidateKey, referenceVersion: submittedReference });
    } catch (error) {
      if (mounted.current && !controller.signal.aborted) setTryOnError(error.message || "The preview couldn't be created. Please try again.");
    } finally {
      if (mounted.current && tryOnController.current === controller) { tryOnController.current = null; setTryingOn(false); }
    }
  };

  const analyze = async (event) => {
    event.preventDefault();
    if (submitting.current || !canAnalyze) return;
    submitting.current = true;
    const version = ++analysisVersion.current;
    const controller = new AbortController();
    analysisController.current = controller;
    const submittedWardrobe = wardrobeFingerprint;
    const submittedReference = referenceVersion;
    comparedWardrobe.current = submittedWardrobe;
    setAnalyzing(true);
    setAnalysisError("");
    setResult(null);
    try {
      const value = await request("/api/shopping/analyze", {
        method: "POST",
        signal: controller.signal,
        body: JSON.stringify({
          image: prepared.dataUrl,
          ...(prepared.websiteSource ? { websiteSource: prepared.websiteSource } : {}),
          modelReferenceId,
          modelReferenceVersion: selectedReference.imageUrl,
          notes: notes.trim(),
          wardrobeItems,
        }),
      });
      if (!value.assessment || !Object.hasOwn(VERDICTS, value.assessment.verdict) || typeof value.assessment.summary !== "string") throw new Error("The response was incomplete. Please try the check again.");
      if (!mounted.current || controller.signal.aborted || version !== analysisVersion.current) return;
      if (latestReference.current !== submittedReference) {
        comparedWardrobe.current = null;
        return;
      }
      if (latestWardrobe.current !== submittedWardrobe) {
        setAnalysisError("Your wardrobe has changed. Check this piece again for an updated comparison.");
        return;
      }
      setAnalysisError("");
      setResult({ ...value, referenceVersion: submittedReference });
    } catch (error) {
      if (mounted.current && !controller.signal.aborted && version === analysisVersion.current) setAnalysisError(error.message || "The check couldn't be completed. Please try again.");
    } finally {
      if (mounted.current && version === analysisVersion.current) {
        submitting.current = false;
        setAnalyzing(false);
      }
    }
  };

  useEffect(() => {
    if (result && active) {
      resultHeading.current?.focus({ preventScroll: true });
      resultHeading.current?.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
    }
  }, [result, active]);

  // A bought piece goes through the normal wardrobe import and its review.
  // Product links are read again so the saved item keeps its retailer details.
  const addToWardrobe = () => {
    if (!prepared || importing || analyzing || !onAddToWardrobe) return;
    if (prepared.websiteSource) onAddToWardrobe({ websiteUrl: prepared.websiteSource.url });
    else if (prepared.file) onAddToWardrobe({ file: prepared.file });
  };

  const fileDragged = (event) => active && [...event.dataTransfer.types].includes("Files");

  return <main className="shopping-page">
    <header className="shopping-page-heading">
      <h1>Worth adding?</h1>
      <p>See how a new piece could suit you and work with what you own.</p>
    </header>

    <WardrobeGaps wardrobeItems={wardrobeItems} fingerprint={wardrobeFingerprint} itemsById={itemsById} loading={loading} wardrobeError={wardrobeError}
      config={config} configLoading={configLoading} configError={configError} analyzing={analyzing || importing || preparing || tryingOn} onBusyChange={setFindingGaps} />

    <form className="shopping-form" onSubmit={analyze} noValidate>
      <div className="shopping-workspace">
        <section className="shopping-upload-section" aria-labelledby={`${id}-upload-title`}>
          <h2 id={`${id}-upload-title`} className="shopping-section-title">The piece you’re considering</h2>
          <div className="shopping-link-import" aria-busy={importing}>
            <label className="shopping-field" htmlFor={`${id}-website-url`}><span>Product URL</span></label>
            <div className="shopping-link-controls">
              <input id={`${id}-website-url`} type="url" name="websiteUrl" inputMode="url" autoComplete="url" placeholder="https://shop.example/product" value={websiteUrl} disabled={analyzing || importing} aria-describedby={`${id}-link-hint`}
                onChange={(event) => setWebsiteUrl(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void importWebsite(); } }} />
              <button type="button" className="shopping-secondary" onClick={() => void importWebsite()} disabled={analyzing || findingGaps || importing || tryingOn || !websiteUrl.trim()}><LinkSimple size={16} aria-hidden="true" />{importing ? "Importing…" : "Import link"}</button>
            </div>
            <p id={`${id}-link-hint`} className="shopping-small">Import the product photo and details, then check the piece when you’re ready.</p>
            {importing ? <div className="shopping-link-progress" role="status"><div className="shopping-progress-line" aria-hidden="true" /><p className="shopping-small">Finding the product photo and details…</p><button type="button" className="shopping-text-button" onClick={cancelImport}>Cancel import</button></div> : null}
          </div>
          <p className="shopping-upload-alternative">Or add a photo or screenshot</p>
          <div className={`shopping-upload${dragging ? " is-dragging" : ""}${prepared ? " has-image" : ""}`}
            onDragEnter={(event) => { if (fileDragged(event)) { event.preventDefault(); if (!submitting.current) { dragDepth.current += 1; setDragging(true); } } }}
            onDragOver={(event) => { if (fileDragged(event)) { event.preventDefault(); event.dataTransfer.dropEffect = submitting.current ? "none" : "copy"; } }}
            onDragLeave={(event) => { if (fileDragged(event)) { event.preventDefault(); dragDepth.current = Math.max(0, dragDepth.current - 1); if (!dragDepth.current) setDragging(false); } }}
            onDrop={(event) => { if (fileDragged(event)) { event.preventDefault(); dragDepth.current = 0; setDragging(false); acceptFiles([...event.dataTransfer.files]); } }}
          >
            {prepared ? <img className="shopping-upload-preview" src={prepared.dataUrl} alt={prepared.websiteSource ? prepared.websiteSource.name : "The shopping image you selected"} /> : preparing ? <div className="shopping-upload-empty" role="status"><div className="shopping-progress-line" aria-hidden="true" /><p className="shopping-upload-title">Preparing your photo…</p><button type="button" className="shopping-text-button" onClick={removeImage}>Cancel</button></div> : <div className="shopping-upload-empty">
              <UploadSimple size={30} weight="light" aria-hidden="true" />
              <p className="shopping-upload-title">Add a photo or screenshot</p>
              <p>Use a saved listing or a photo from a shop.</p>
              <button ref={chooseImageButton} type="button" className="shopping-primary" onClick={() => fileInput.current?.click()}>Choose image</button>
              <p className="shopping-upload-hint">You can also drop or paste an image here.</p>
            </div>}
            {dragging ? <div className="shopping-drop-message" aria-hidden="true">Drop your image here</div> : null}
          </div>
          <input className="shopping-file-input" ref={fileInput} id={`${id}-file`} type="file" accept="image/*,.heic,.heif" aria-label="Choose a shopping image" disabled={analyzing} tabIndex={-1} onChange={(event) => { acceptFiles([...event.target.files]); event.target.value = ""; }} />
          {prepared ? <div className="shopping-image-details">
            <div><p className="shopping-file-name" title={prepared.name}>{prepared.name}</p><p className="shopping-small">Ready to check.</p></div>
            <div className="shopping-image-actions"><button type="button" className="shopping-text-button" disabled={analyzing} onClick={() => fileInput.current?.click()}>Replace</button><button type="button" className="shopping-remove" onClick={removeImage} disabled={analyzing} aria-label="Remove shopping image"><X size={18} aria-hidden="true" /></button></div>
          </div> : null}
          {prepared?.websiteSource ? <section className="shopping-product-source" aria-labelledby={`${id}-source-title`} aria-live="polite">
            <p className="shopping-small shopping-source-label">Imported from a product page</p>
            <h3 id={`${id}-source-title`}>{prepared.websiteSource.name}</h3>
            <a className="shopping-source-link" href={prepared.websiteSource.url} target="_blank" rel="noopener noreferrer">{prepared.websiteSource.url}<span className="shopping-sr-only"> (opens in a new tab)</span></a>
            {[prepared.websiteSource.brand, prepared.websiteSource.material, prepared.websiteSource.color].some(Boolean) ? <dl className="shopping-source-details">{[["Brand", prepared.websiteSource.brand], ["Material", prepared.websiteSource.material], ["Colour", prepared.websiteSource.color]].filter(([, value]) => value).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl> : null}
            {prepared.websiteSource.description ? <p className="shopping-source-description">{prepared.websiteSource.description}</p> : null}
            <p className="shopping-small shopping-source-check">Check the photo matches the product and colour you intended before checking this piece.</p>
          </section> : null}
          {prepared && onAddToWardrobe ? <div className="shopping-purchase">
            <div><p className="shopping-purchase-title">Bought it?</p><p className="shopping-small">Add it straight to your wardrobe. You’ll review the cutout and details before it’s saved.</p></div>
            <button type="button" className="shopping-secondary" disabled={analyzing || importing} onClick={addToWardrobe}><CoatHanger size={16} aria-hidden="true" />Add to wardrobe</button>
          </div> : null}
          {imageError ? <p className="shopping-error" role="alert">{uiErrorMessage(imageError)}</p> : null}
        </section>

        <div className="shopping-context">
          <label className="shopping-field" htmlFor={`${id}-notes`}>
            <span>What are you looking for? <em>optional</em></span>
            <textarea id={`${id}-notes`} name="notes" rows={3} maxLength={1500} value={notes} disabled={analyzing} placeholder="An everyday layer, something for a wedding… Add the price or any questions about fit." onChange={(event) => { setNotes(event.target.value); if (result) setResult(null); setAnalysisError(""); }} />
            <small>Include anything the photo doesn’t tell us.</small>
          </label>

          {references.length ? <fieldset className="shopping-reference-picker" disabled={analyzing || configLoading}>
            <legend>Model reference</legend>
            <div className="shopping-reference-options">{references.map((reference) => <label key={reference.id} className={selectedReference?.id === reference.id ? "selected" : ""}>
              <Photo src={reference.imageUrl} alt="" sizes="104px" />
              <span><input type="radio" name={`${id}-reference`} value={reference.id} checked={selectedReference?.id === reference.id} onChange={() => { setModelReferenceId(reference.id); setResult(null); setAnalysisError(""); }} />{reference.label}</span>
            </label>)}</div>
            <button type="button" className="shopping-text-button shopping-refresh-references" onClick={refreshConfig} disabled={configLoading || analyzing}>{configLoading ? "Refreshing…" : "Refresh photos"}</button>
          </fieldset> : null}
          {!selectedReference && references.length ? <p className="shopping-error" role="status">Choose an available model reference to continue.</p> : null}

          <div className="shopping-wardrobe-context">
            <p>{loading ? "Loading your wardrobe…" : `${items.length} ${items.length === 1 ? "piece" : "pieces"} in your wardrobe`}</p>
            <span>We’ll look for new combinations and pieces similar to this one.</span>
          </div>

          {wardrobeProblem ? <div className="shopping-notice" role="status"><p>{wardrobeProblem}</p>{wardrobeError ? <button type="button" className="shopping-text-button" onClick={() => window.location.reload()}>Reload wardrobe</button> : <a className="shopping-text-button" href="/">Go to Wardrobe <ArrowRight size={14} aria-hidden="true" /></a>}</div> : null}
          {setupProblem ? <div className="shopping-notice" role="status"><p>{setupProblem}</p><button type="button" className="shopping-text-button" onClick={refreshConfig} disabled={configLoading || analyzing}>{configLoading ? "Refreshing…" : "Refresh settings"}</button></div> : configLoading ? <p className="shopping-small" role="status">Loading shopping settings…</p> : null}

          <div className="shopping-submit-area">
            <p className="shopping-disclosure">This check sends your image{prepared?.websiteSource ? ", imported product details" : ""}, selected model reference and wardrobe photos to the AI service.</p>
            {config?.visualOverlapEnabled ? <p className="shopping-small">Also compares individual photos of up to three similar owned pieces.</p> : null}
            {analysisError ? <p className="shopping-error" role="alert">{uiErrorMessage(analysisError)}</p> : null}
            <button className="shopping-primary" type="submit" disabled={!canAnalyze}>{analyzing ? "Checking your wardrobe…" : analysisError ? "Try again" : activeResult ? "Check again" : "Check this piece"}<ArrowRight size={17} aria-hidden="true" /></button>
            {analyzing ? <div className="shopping-analysis-progress" role="status"><div className="shopping-progress-line" aria-hidden="true" /><p>Looking at the piece, your reference and possible combinations. This can take a minute.</p></div> : null}
            {prepared ? <div className="shopping-try-on">
              <button type="button" className="shopping-secondary" disabled={!canTryOn} onClick={() => void runTryOn()}><TShirt size={17} aria-hidden="true" />{tryingOn ? "Creating your preview…" : activeTryOn ? "Try on again" : "Try it on"}</button>
              <p className="shopping-disclosure">Sends this image and your selected model reference to the AI service as a paid image request. Nothing is saved.</p>
              {tryingOn ? <div className="shopping-analysis-progress" role="status"><div className="shopping-progress-line" aria-hidden="true" /><p>Dressing your reference in this piece. This usually takes a few seconds.</p></div> : null}
              {tryOnError ? <p className="shopping-error" role="alert">{uiErrorMessage(tryOnError)}</p> : null}
              {activeTryOn && !tryingOn ? <figure className="shopping-try-on-result">
                <img src={activeTryOn.dataUrl} alt="AI preview of you wearing this piece" />
                <figcaption>A rough AI preview for colour and styling. It can't show size or fit, and details may differ from the real piece.</figcaption>
              </figure> : null}
            </div> : null}
            {!prepared && !preparing && !importing && !setupProblem && !wardrobeProblem ? <p className="shopping-small shopping-upload-prompt">Import a product link or add an image to get started.</p> : null}
          </div>
        </div>
      </div>
    </form>

    {activeResult ? <Assessment result={activeResult} itemsById={itemsById} headingRef={resultHeading} titleId={`${id}-assessment-title`} /> : null}
  </main>;
}
