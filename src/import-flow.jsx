import { CHROMA_CLEANUP_RECIPE } from "../shared/chroma-cleanup.mjs";
import { prepareOriginalCutout } from "./background-removal.mjs";
import { CopyPrompt, ModeledPhotoUpload } from "./modeled-photo-controls.jsx";
import { OptimizedImage } from "./OptimizedImage.jsx";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowCounterClockwise, Check, LinkSimple, Plus, SpinnerGap, Trash, UploadSimple, WarningCircle, X } from "@phosphor-icons/react";
import { IMAGE_ACCEPT, isImageUpload, prepareUploadImage } from "./image-upload.mjs";
import { activeImportJobIds, importPollUrls, nextPollDelay, POLL_MIN_MS } from "./import-polling.mjs";
import { isDetectionRetryRunning } from "../shared/detection-retry.mjs";
import { WARDROBE_CATEGORIES } from "../shared/wardrobe-order.mjs";
import { uiErrorMessage } from "./ui-error.mjs";
import { ImageCheck } from "./image-check.jsx";
import { marksFor, PhotoMarkup } from "./photo-markup.jsx";
import { ImageCompare } from "./image-compare.jsx";
import "./import-flow.css";

export function trapDialogTab(event) {
  if (event.key !== "Tab") return;
  const focusable = [...event.currentTarget.querySelectorAll('button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]')].filter((element) => element.getClientRects().length);
  const first = focusable[0];
  const last = focusable.at(-1);
  if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
  else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
}

const API = "/api/import/jobs";
const ASSET_API = "/api/import/assets";
const CONFIG_API = "/api/import/config";
const HEX_COLOR = /^#[0-9a-f]{6}$/i;

async function api(path, options, retries = 0) {
  const response = await fetch(path, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options?.headers || {}) },
  });
  let value = null;
  let unreadable = false;
  try { value = await response.json(); }
  catch { unreadable = true; }
  const errorText = value && typeof value === "object" ? value.error : undefined;
  if (response.status === 409 && /Another wardrobe operation is still running|EBUSY/.test(errorText || "")
    && path.includes("/cleanup-") && retries < 6) {
    await new Promise(resolve => setTimeout(resolve, Math.min(500 * 2 ** retries, 4000)));
    return api(path, options, retries + 1);
  }
  if (!response.ok) throw Object.assign(new Error(uiErrorMessage(errorText, "This import could not be updated. Please try again.")), { status: response.status });
  if (unreadable || value === null || typeof value !== "object") {
    throw Object.assign(new Error("This import response could not be read. Please refresh and try again."), { uncertain: true });
  }
  return value;
}

const isJobRecord = (value) => Boolean(value && typeof value === "object" && typeof value.id === "string" && value.stages && typeof value.stages === "object");
const isVisibleJob = (job) => isJobRecord(job)
  && job.status !== "complete"
  && job.stages.crop?.status !== "rejected"
  && job.stages.garment?.status !== "rejected"
  && job.stages.modeled?.status !== "rejected";

function deriveStatus(job) {
  if (isDetectionRetryRunning(job)) return { tone: "processing", text: "Checking with Sol…" };
  if (job.detectionRetry?.status === "review") return { tone: "ready", text: "New crop ready for review" };
  const crop = job.stages?.crop;
  const garment = job.stages?.garment;
  const modeled = job.stages?.modeled;
  if (job.error || crop?.status === "failed" || garment?.status === "failed" || modeled?.status === "failed") return { tone: "error", text: "Import needs attention", detail: crop?.error || garment?.error || modeled?.error || job.error };
  if (modeled?.status === "ready") return { tone: "ready", text: "Ready to create a new photo" };
  if (modeled?.status === "review") return { tone: "ready", text: "Modelled photo ready for review" };
  if (modeled?.status === "processing") return { tone: "processing", text: "Creating modelled photo…" };
  if (garment?.status === "cleaning") return { tone: "processing", text: garment.cleanupMode?.startsWith("native-transparent-") ? "Preparing transparent cutout…" : "Cleaning garment edges…" };
  if (garment?.status === "review") return { tone: "ready", text: "Ready for review" };
  if (garment?.status === "approved") return { tone: "processing", text: "Creating modelled photo…" };
  if (crop?.status === "review") return { tone: "ready", text: job.canUseOriginal ? "Product image ready for review" : "Crop ready for review" };
  if (crop?.status === "approved") return { tone: "processing", text: "Creating garment image…" };
  if (crop?.status === "rejected" || garment?.status === "rejected" || modeled?.status === "rejected") return { tone: "complete", text: "Import declined" };
  return { tone: "processing", text: "Finding clothing in your image…" };
}

function reviewStageFor(job) {
  if (["ready", "review", "failed"].includes(job.stages?.modeled?.status)) return "modeled";
  if (job.stages?.garment?.status === "review") return "garment";
  if (job.stages?.crop?.status === "review") return "crop";
  return null;
}

function hasCleanupFailure(job) {
  return job.stages?.garment?.status === "failed" && Boolean(job.stages?.garment?.failedAssetUrl)
    && !job.stages?.garment?.cleanupMode?.startsWith("native-transparent-");
}

function defaultDraft(job) {
  const metadata = job.metadata || {};
  return {
    name: metadata.name || "New piece",
    part: metadata.part || "upperbody",
    color: metadata.color || "#d8d0c2",
    secondaryColor: metadata.secondaryColor || "",
    tags: Array.isArray(metadata.tags) ? metadata.tags.join(", ") : (metadata.tags || ""),
  };
}

function ModelReferencePicker({ references, selected, onSelect, onRefresh, disabled }) {
  return <fieldset className="import-reference-picker" disabled={disabled}>
    <legend>Reference photo</legend>
    <div className="import-reference-options">
      {references.map((reference) => <label key={reference.id} className={selected === reference.id ? "is-selected" : ""}>
        <OptimizedImage src={reference.imageUrl} sizes="80px" alt="" />
        <span><input type="radio" name="model-reference" value={reference.id} checked={selected === reference.id} onChange={() => onSelect(reference.id)} />{reference.label}</span>
      </label>)}
    </div>
    {!references.some((reference) => reference.id === selected) && <p className="import-field-error">This reference is unavailable. Choose another photo.</p>}
    <button className="import-reference-refresh" type="button" onClick={onRefresh}>Refresh photos</button>
  </fieldset>;
}

function DetectionRetryReview({ job, busy, checking, onAction }) {
  const retry = job.detectionRetry;
  const candidates = retry?.candidates || [];
  const resultModelName = retry?.model === "gpt-5.6-terra" ? "Terra" : "Sol";
  const [selectedId, setSelectedId] = useState("");
  useEffect(() => setSelectedId(""), [retry?.id]);
  if (retry?.status === "review") return <div className="import-detection-retry">
    <fieldset className="import-detection-candidates" disabled={busy}>
      <legend>{resultModelName} found {candidates.length} {candidates.length === 1 ? "item" : "items"}</legend>
      <p className="import-card__detail">{candidates.length ? "Choose the intended item for this import. Your current crop stays visible until you use a result." : "No distinct wearable item was found. You can keep your current crop."}</p>
      <div className="import-detection-options">{candidates.map((candidate) => <label key={candidate.id} className={selectedId === candidate.id ? "is-selected" : ""}>
        <OptimizedImage src={candidate.assetUrl} sizes="120px" alt={candidate.metadata?.name || "Detected item"} />
        <span><input type="radio" name={`detection-${job.id}`} value={candidate.id} checked={selectedId === candidate.id} onChange={() => setSelectedId(candidate.id)} />{candidate.metadata?.name || "Detected item"}</span>
      </label>)}</div>
    </fieldset>
    <div className="import-actions">
      <button className="import-button" disabled={busy} onClick={() => onAction("discard", { retryId: retry.id })}>Keep current crop</button>
      {candidates.length > 0 && <button className="import-button import-button--primary" disabled={busy || !candidates.some((candidate) => candidate.id === selectedId)} onClick={() => onAction("accept", { retryId: retry.id, candidateId: selectedId })}>Use selected item</button>}
    </div>
  </div>;
  return <div className="import-detection-retry">
    <button className="import-button" disabled={busy || checking} onClick={() => onAction("retry", { requestId: crypto.randomUUID() })}>{checking ? <SpinnerGap size={14} className="import-spinner" /> : <ArrowCounterClockwise size={14} />} {checking ? "Checking with Sol…" : "Retry with Sol"}</button>
    <p className="import-card__detail" role={checking ? "status" : undefined}>{checking ? "Your current crop is kept while Sol checks the original image." : "For missed items or incomplete crops. Uses paid credits; you review the result before applying it."}</p>
    {job.detectionRetryAttempt?.status === "started" && !checking && <p className="import-field-error">The previous check may have been interrupted. Your current crop is kept. Try again when you're ready.</p>}
    {job.detectionRetryAttempt?.status === "failed" && <p className="import-field-error">{uiErrorMessage(job.detectionRetryAttempt.error, "Sol could not finish. Your current crop is unchanged.")}</p>}
  </div>;
}

function CutoutPreview({ asset, previousAsset, diagnostics, highlight, onLoaded }) {
  const [background, setBackground] = useState("checker");
  const [zoom, setZoom] = useState(false);
  return <div>
    <div className="import-cleanup-toolbar"><label>Preview background <select value={background} onChange={e => setBackground(e.target.value)}><option value="checker">Checkerboard</option><option value="light">Light</option><option value="dark">Dark</option></select></label><button className="import-button" onClick={() => setZoom(!zoom)}>{zoom ? "Fit image" : "Zoom in"}</button></div>
    <div className={`import-cleanup-viewport is-${background}`}>
      <div className={`import-cutout-frame${zoom ? " is-zoomed" : ""}`}>
        {/* Zooming pans the viewport, so it shows the new image alone. */}
        <ImageCompare key={asset} before={zoom ? null : previousAsset} after={asset} alt="Garment ready for review" unoptimized onLoad={() => onLoaded(asset)}>
          <img src={asset} alt="Garment ready for review" onLoad={() => onLoaded(asset)} onError={() => onLoaded(null)} />
        </ImageCompare>
        {highlight && diagnostics?.regions?.length > 0 && <svg viewBox={`0 0 ${diagnostics.width} ${diagnostics.height}`} aria-label="Edges to check">{diagnostics.regions.map((r, i) => <rect key={i} x={Math.max(0, r.x-5)} y={Math.max(0, r.y-5)} width={r.width+10} height={r.height+10} fill="none" stroke="#b84b33" strokeWidth="2" />)}</svg>}
      </div>
    </div>
  </div>;
}

function ReviewEditor({ cleanupEditor, job, stage, draft, setDraft, regenPrompt, setRegenPrompt, imageChoice, setImageChoice, references, selectedReference, setSelectedReference, refreshReferences, busy, detectionBusy, onDetectionAction, onAction, onUpload, onCroppingChange, imageChecksReady = false, active = true }) {
  const [cropping, setCropping] = useState(false);
  const handleCropEditing = useCallback((editing) => {
    setCropping(editing);
    onCroppingChange?.(job.id, editing);
  }, [job.id, onCroppingChange]);
  const isCrop = stage === "crop";
  const detectionChecking = detectionBusy || isDetectionRetryRunning(job);
  const detectionReview = isCrop && job.detectionRetry?.status === "review";
  const decisionBusy = busy || detectionChecking || detectionReview;
  const isGarment = stage === "garment";
  const useOriginal = isCrop && imageChoice === "original";
  const [loadedGarment, setLoadedGarment] = useState(null);
  const originalGarment = isGarment && job.stages.garment.source === "original";
  const isReady = job.stages[stage]?.status === "ready";
  const [marks, setMarks] = useState(null);
  const canMark = stage === "modeled" && ["review", "failed"].includes(job.stages.modeled.status) && job.stages.modeled.assetUrl?.startsWith(`${ASSET_API}/${job.id}/`);
  const activeMarks = canMark ? marksFor(marks, job.stages.modeled.assetUrl) : null;
  const isFailed = job.stages[stage]?.status === "failed";
  const referenceChanged = stage === "modeled" && job.stages.modeled.source !== "uploaded" && selectedReference !== (job.modelReferenceId || "default");
  const referenceAvailable = references.some((reference) => reference.id === selectedReference);
  const asset = useOriginal ? job.originalAssetUrl : job.stages[stage]?.assetUrl || job.stages.garment.assetUrl;
  const previousAsset = !isCrop && job.stages[stage]?.status === "review" ? job.stages[stage].previousAssetUrl : null;
  const primaryValid = HEX_COLOR.test(draft.color);
  const secondaryValid = !draft.secondaryColor || HEX_COLOR.test(draft.secondaryColor);
  return (
    <div className="import-editor">
      {isGarment ? <div className="import-garment-review">
        <CutoutPreview onLoaded={setLoadedGarment} asset={asset} previousAsset={previousAsset} diagnostics={job.stages.garment.cleanupAssetDiagnostics || job.stages.garment.cleanupDiagnostics} highlight={job.stages.garment.cleanupNeedsReview} />
        {job.stages.garment.cleanupNeedsReview && <p className="import-field-error" role="status">Some edges need a closer look. Check the marked areas or adjust the cleanup before approving.</p>}
        {cleanupEditor && <details className="import-edge-options"><summary>Adjust edges</summary>{cleanupEditor}</details>}
      </div> : <ImageCompare key={asset} className="import-editor__preview" before={previousAsset} after={asset} alt="Generated modelled look"><OptimizedImage className={`import-editor__preview${useOriginal || originalGarment ? " has-transparency" : ""}`} src={asset} alt={useOriginal || originalGarment ? "Original product image" : isCrop ? "Detected item crop" : isGarment ? "Extracted garment" : isFailed && !job.stages[stage]?.assetUrl ? "Garment awaiting modelled photo" : "Generated modelled look"} /></ImageCompare>}
      <div className="import-fields">
        {isCrop ? <ImageCheck kind="preflight" endpoint={`${API}/${job.id}/preflight`} fingerprint={JSON.stringify([job.updatedAt, job.metadata, job.stages.crop])} enabled={imageChecksReady} active={active} disabled={decisionBusy || cropping} /> : null}
        <p className="import-editor__stage">{isCrop ? "Detected item" : isGarment ? "Garment image" : "Modelled photo"}</p>
        {job.websiteSource && <div className="import-website-source"><a href={job.websiteSource.url} target="_blank" rel="noopener noreferrer">{job.websiteSource.name} <LinkSimple size={14} aria-hidden="true" /></a><p className="import-card__detail">{[job.websiteSource.brand, job.websiteSource.material].filter(Boolean).join(" · ")}</p>{isCrop && <p className="import-card__detail">Check that the crop shows the product and colour you want to import.</p>}</div>}
        {isCrop ? (
          <fieldset className="import-image-choice" disabled={decisionBusy || cropping}>
            <legend>{job.canUseOriginal ? "This looks like a clean product photo" : "How would you like to prepare this item?"}</legend>
            <label><input type="radio" name={`image-choice-${job.id}`} value="original" checked={imageChoice === "original"} onChange={() => setImageChoice("original")} /><span><strong>Use original image</strong><small>Keep the photographed item and remove its background if needed.</small></span></label>
            <label><input type="radio" name={`image-choice-${job.id}`} value="extract" checked={imageChoice === "extract"} onChange={() => setImageChoice("extract")} /><span><strong>Extract garment</strong><small>Generate a clean garment cutout with a transparent background.</small></span></label>
            <label><input type="radio" name={`image-choice-${job.id}`} value="tidy" checked={imageChoice === "tidy"} onChange={() => setImageChoice("tidy")} /><span><strong>Gently tidy garment</strong><small>Extract the garment, gently straighten awkward angles and soften distracting creases. Keep its details, texture and natural drape.</small></span></label>
            {!job.canUseOriginal && imageChoice === "original" && <p className="import-card__detail">Use this only when the full original shows one isolated item, without a person or other products. Check the cutout before approving.</p>}
          </fieldset>
        ) : isGarment ? (
          <>
            {originalGarment && <p className="import-card__detail">Your original item is ready on a transparent background. Check the edges and details below. Approving it adds the item and creates a modelled preview.</p>}
            {job.tidyGarment && <p className="import-card__detail">Check the tidied image against your original. Details, fabric texture and natural folds should stay true to the garment. <a href={job.originalAssetUrl} target="_blank" rel="noopener noreferrer">View original</a></p>}
            <div className="import-field"><label htmlFor={`name-${job.id}`}>Name</label><input id={`name-${job.id}`} value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} /></div>
            <div className="import-field"><label htmlFor={`part-${job.id}`}>Category</label><select id={`part-${job.id}`} value={draft.part} onChange={(event) => setDraft({ ...draft, part: event.target.value })}>{WARDROBE_CATEGORIES.map(({ id, label }) => <option value={id} key={id}>{label}</option>)}</select></div>
            <div className="import-colours">
              <div className="import-field"><label htmlFor={`primary-${job.id}`}>Main colour</label><div className="import-colour-picker"><input id={`primary-${job.id}`} type="color" value={primaryValid ? draft.color : "#000000"} onChange={(event) => setDraft({ ...draft, color: event.target.value })} /><label htmlFor={`primary-${job.id}`}>Choose colour</label></div>{!primaryValid && <small className="import-field-error">Choose a main colour to continue.</small>}</div>
              <div className="import-field"><label htmlFor={`secondary-${job.id}`}>Second colour <span>optional</span></label>{draft.secondaryColor ? <div className="import-colour-picker"><input id={`secondary-${job.id}`} type="color" value={secondaryValid ? draft.secondaryColor : "#000000"} onChange={(event) => setDraft({ ...draft, secondaryColor: event.target.value })} /><button type="button" className="import-text-button" onClick={() => setDraft({ ...draft, secondaryColor: "" })}>Remove</button></div> : <button id={`secondary-${job.id}`} type="button" className="import-button import-add-colour" onClick={() => setDraft({ ...draft, secondaryColor: "#d8d0c2" })}><Plus size={14} aria-hidden="true" /> Add colour</button>}{!secondaryValid && <small className="import-field-error">Choose a second colour or remove it.</small>}</div>
            </div>
            <div className="import-field"><label htmlFor={`tags-${job.id}`}>Details</label><input id={`tags-${job.id}`} value={draft.tags} placeholder="casual, cotton, striped" onChange={(event) => setDraft({ ...draft, tags: event.target.value })} /></div>
          </>
        ) : <p className="import-card__detail">{isReady ? "Choose a reference photo, add any changes below, then create a new photo. Your current photo stays until you approve a replacement." : isFailed ? "The modelled photo could not be created. Try again, or upload a photo you made elsewhere." : "Approve this photo to save it with your wardrobe piece, or create another with a different reference or setting."}</p>}
        {!isCrop && <ModelReferencePicker references={references} selected={selectedReference} onSelect={setSelectedReference} onRefresh={refreshReferences} disabled={decisionBusy || cropping} />}
        {referenceChanged && !isFailed && <p className="import-card__detail">Create a new photo to use this reference.</p>}
        {canMark && <PhotoMarkup key={`marks-${job.stages.modeled.assetUrl}`} src={job.stages.modeled.assetUrl} value={marks} className="import-button" primaryClassName="import-button import-button--primary" disabled={decisionBusy || cropping} onChange={setMarks} />}
        {!isCrop && <div className="import-field import-regenerate-field">
          <label htmlFor={`regenerate-${job.id}-${stage}`}>{activeMarks ? "What should change in the marked area?" : <>{originalGarment ? "Cutout instructions" : "What would you like to change?"} <span>optional</span></>}</label>
          <textarea id={`regenerate-${job.id}-${stage}`} rows="3" value={regenPrompt} onChange={(event) => setRegenPrompt(event.target.value)} placeholder={isGarment ? "Example: preserve the original zipper and remove the retail tag" : activeMarks ? "Example: remove this zip and keep the jacket closed" : "Example: use a quiet evening street and show the full garment"} />
        </div>}
        {isCrop && !job.modeledReplacement && job.stages?.garment?.status === "pending" && <DetectionRetryReview job={job} busy={busy} checking={detectionChecking} onAction={onDetectionAction} />}
        <div className="import-actions">
          {!isFailed && !isReady && <button className="import-button" disabled={decisionBusy || cropping} onClick={() => onAction("reject")}><Trash size={14} /> Reject</button>}
          {!isCrop && <button className="import-button" disabled={decisionBusy || cropping || (stage === "modeled" && !referenceAvailable) || (activeMarks && !regenPrompt.trim())} onClick={() => onAction("regenerate", regenPrompt, activeMarks ? { markup: activeMarks.dataUrl, baseImage: job.stages.modeled.assetUrl } : undefined)}><ArrowCounterClockwise size={14} /> {activeMarks ? "Apply marked edit" : isFailed ? "Try again" : originalGarment ? "Extract garment" : isGarment ? "Create new cutout" : "Create new photo"}</button>}
          {isFailed && <CopyPrompt prompt={job.stages[stage]?.generationPrompt} className="import-button" disabled={decisionBusy || cropping} />}
          {!isFailed && !isReady && <button className="import-button import-button--primary" disabled={decisionBusy || cropping || (isGarment && loadedGarment !== asset) || referenceChanged || (isGarment && !referenceAvailable) || (isGarment && (!draft.name.trim() || !primaryValid || !secondaryValid))} onClick={() => onAction(useOriginal ? "use-original" : "approve")}><Check size={14} weight="bold" /> {isCrop ? useOriginal ? "Use original image" : imageChoice === "tidy" ? "Tidy & extract garment" : "Extract garment" : "Approve"}</button>}
        </div>
        {stage === "modeled" && <ModeledPhotoUpload key={job.id} className="import-button" disabled={busy} onUpload={onUpload} onEditingChange={handleCropEditing} />}
      </div>
    </div>
  );
}

function CleanupEditor({ job, tolerance, setTolerance, busy, active, onPreview, onAccept }) {
  const stage = job.stages.garment;
  const [background, setBackground] = useState("checker");
  const [zoom, setZoom] = useState(false);
  const [attempted, setAttempted] = useState(null);
  const [loadedPreview, setLoadedPreview] = useState(null);
  const [imageError, setImageError] = useState(null);
  const target = `${job.id}:${stage.failedAssetUrl}:${tolerance}`;
  const current = Boolean(stage.cleanupPreviewUrl && stage.cleanupTolerance === tolerance && stage.cleanupRecipe === CHROMA_CLEANUP_RECIPE);
  // Wait for the active mutation, then render the newest setting. Never drop
  // changes made while an older preview is running or accept an unseen result.
  useEffect(() => {
    if (!active || busy || current || attempted === target) return;
    const timer = setTimeout(() => { setAttempted(target); onPreview(tolerance); }, 350);
    return () => clearTimeout(timer);
  }, [active, busy, current, attempted, target, tolerance, onPreview]);
  return (
    <div className="import-cleanup-editor">
      <p className="import-editor__stage">Background cleanup</p>
      <button className="import-button" disabled={busy} onClick={() => onPreview("auto")}>Clean edges automatically</button>
      <p className="import-card__detail">Cleanup updates automatically using the saved image, with no generation charge. Check the edges on light and dark backgrounds.</p>
      <div className="import-cleanup-toolbar">
        <label>Preview background <select value={background} onChange={event => setBackground(event.target.value)}><option value="checker">Checkerboard</option><option value="light">Light</option><option value="dark">Dark</option></select></label>
        <button className="import-button" aria-pressed={zoom} onClick={() => setZoom(value => !value)}>{zoom ? "Fit image" : "Zoom in"}</button>
      </div>
      <div className={`import-cleanup-viewport is-${background}`} aria-busy={busy || !current}>
        {stage.cleanupPreviewUrl ? <img className={zoom ? "is-zoomed" : ""} src={stage.cleanupPreviewUrl} alt="Transparent garment cleanup preview" onLoad={() => setLoadedPreview(stage.cleanupPreviewUrl)} onError={() => setImageError(stage.cleanupPreviewUrl)} /> : <p>Preparing cleanup…</p>}
      </div>
      <p className="import-card__detail" role="status">{busy || (!current && attempted !== target) ? "Updating preview…" : !current ? "Preview could not be updated. Try again." : (Boolean(imageError) && imageError === stage.cleanupPreviewUrl) ? "Preview image could not load. Try again." : loadedPreview !== stage.cleanupPreviewUrl ? "Loading preview…" : stage.cleanupDiagnostics?.contaminatedPixels > 1 ? "Some edge colour may remain. Inspect the preview before using it." : "Preview ready."}</p>
      <details className="import-cleanup-adjustments">
        <summary>Adjust cleanup</summary>
        <div className="import-field import-cleanup-strength">
          <label htmlFor={`cleanup-${job.id}`}>Edge cleanup <strong>{tolerance}</strong></label>
          <input id={`cleanup-${job.id}`} type="range" min="18" max="110" step="2" value={tolerance} onChange={event => setTolerance(Number(event.target.value))} />
          <div className="import-cleanup-scale"><span>Gentler</span><span>Stronger</span></div>
        </div>
        <details><summary>View before cleanup</summary><img className="import-cleanup-source" src={stage.cleanupSourceUrl || stage.failedAssetUrl} alt="Generated garment before background cleanup" /></details>
      </details>
      <div className="import-actions">
        {((!current && attempted === target) || (Boolean(imageError) && imageError === stage.cleanupPreviewUrl)) && !busy && <button className="import-button" onClick={() => { setImageError(null); if (current) onPreview(tolerance); else setAttempted(null); }}><ArrowCounterClockwise size={14} /> Retry preview</button>}
        <button className="import-button import-button--primary" disabled={busy || !current || loadedPreview !== stage.cleanupPreviewUrl || (Boolean(imageError) && imageError === stage.cleanupPreviewUrl)} onClick={onAccept}><Check size={14} weight="bold" /> Use this cleanup</button>
      </div>
    </div>
  );
}

export function WardrobeImportFlow({ onGarmentApproved, onModeledApproved, externalConfig, regenerationRequest, onRegenerationHandled, purchaseRequest, onPurchaseHandled, onOpenSetup, traySlot }) {
  const inputRef = useRef(null);
  const dialogRef = useRef(null);
  const panelRef = useRef(null);
  const closeRef = useRef(null);
  const uploadPreviews = useRef(new Set());
  const [uploads, setUploads] = useState([]);
  const [jobs, setJobs] = useState([]);
  const [drafts, setDrafts] = useState({});
  const [regenerationPrompts, setRegenerationPrompts] = useState({});
  const [imageChoices, setImageChoices] = useState({});
  const [referenceChoices, setReferenceChoices] = useState({});
  const [cleanupTolerances, setCleanupTolerances] = useState({});
  const [dragging, setDragging] = useState(false);
  const [open, setOpen] = useState(false);
  const [websiteUrl, setWebsiteUrl] = useState("");
  useEffect(() => {
    if (!open) return undefined;
    const dialog = dialogRef.current;
    const previousFocus = document.activeElement;
    document.body.classList.add("import-open");
    if (!dialog.open) dialog.showModal();
    if (panelRef.current) panelRef.current.scrollTop = 0;
    closeRef.current?.focus({ preventScroll: true });
    return () => {
      if (dialog.open) dialog.close();
      document.body.classList.remove("import-open");
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus({ preventScroll: true });
    };
  }, [open]);
  const [selectedReviewId, setSelectedReviewId] = useState(null);
  const [busyId, setBusyId] = useState(null);
  const busyIdRef = useRef(null);
  busyIdRef.current = busyId;
  const [croppingJobId, setCroppingJobId] = useState(null);
  const handleCroppingChange = useCallback((jobId, editing) => {
    setCroppingJobId((current) => editing ? jobId : (current === jobId ? null : current));
  }, []);
  const [cutoutProgress, setCutoutProgress] = useState("");
  const cutoutController = useRef(null);
  useEffect(() => () => cutoutController.current?.abort(), []);
  const [detectionBusyId, setDetectionBusyId] = useState(null);
  const [, updateDetectionClock] = useState(0);
  const mutationRef = useRef(false);
  const uploadingRef = useRef(0);
  const readVersion = useRef(0);
  const removedJobIds = useRef(new Set());
  const jobsLoadController = useRef(null);
  const [error, setError] = useState("");
  const [undetected, setUndetected] = useState([]);
  const [setup, setSetup] = useState(() => externalConfig || null);
  const [queueState, setQueueState] = useState("loading");
  const [queueError, setQueueError] = useState("");
  const jobsLoaded = queueState === "loaded";
  const handledPurchase = useRef(null);
  const [openingModeled, setOpeningModeled] = useState(false);
  const hasStartedDetection = jobs.some((job) => isDetectionRetryRunning(job));
  useEffect(() => {
    if (!hasStartedDetection) return undefined;
    const timer = setInterval(() => updateDetectionClock((value) => value + 1), 1000);
    return () => clearInterval(timer);
  }, [hasStartedDetection]);

  useEffect(() => {
    if (externalConfig && typeof externalConfig === "object") setSetup(externalConfig);
  }, [externalConfig]);

  useEffect(() => {
    if (!regenerationRequest) return;
    let cancelled = false;
    setOpen(true); setError(""); setOpeningModeled(true);
    api(`/api/import/wardrobe/${regenerationRequest.id}/modeled`, { method: "POST" })
      .then((job) => {
        if (cancelled) return;
        if (!isJobRecord(job)) throw Object.assign(new Error("This import response could not be read. Please refresh and try again."), { uncertain: true });
        readVersion.current += 1;
        removedJobIds.current.delete(job.id);
        setJobs((current) => [...current.filter((item) => item.id !== job.id), job]);
        setDrafts((current) => ({ ...current, [job.id]: current[job.id] || defaultDraft(job) }));
        setReferenceChoices((current) => ({ ...current, [job.id]: job.modelReferenceId || "default" }));
        setSelectedReviewId(job.id);
      })
      .catch((requestError) => { if (!cancelled) setError(requestError.message); })
      .finally(() => {
        if (!cancelled) {
          setOpeningModeled(false);
          onRegenerationHandled?.(regenerationRequest);
        }
      });
    return () => { cancelled = true; };
  }, [regenerationRequest, onRegenerationHandled]);

  const refreshReferences = useCallback(async () => {
    try {
      const next = await api(CONFIG_API);
      if (typeof next?.ready === "boolean") setSetup(next);
    } catch (requestError) { setError(requestError.message); }
  }, []);
  useEffect(() => { if (open) void refreshReferences(); }, [open, refreshReferences]);

  const uploadLifecycle = useRef(0);
  useLayoutEffect(() => {
    // Release previews only after React has replaced or removed their images.
    const visibleUrls = new Set(uploads.map((upload) => upload.previewUrl));
    for (const url of uploadPreviews.current) {
      if (!visibleUrls.has(url)) {
        URL.revokeObjectURL(url);
        uploadPreviews.current.delete(url);
      }
    }
  }, [uploads]);
  useEffect(() => () => {
    uploadLifecycle.current += 1;
    uploadPreviews.current.forEach((url) => URL.revokeObjectURL(url));
    uploadPreviews.current.clear();
  }, []);

  const reconcileStoredJobs = useCallback((storedJobs) => {
    const visibleStored = storedJobs.filter((job) => isVisibleJob(job) && !removedJobIds.current.has(job.id));
    setJobs((current) => {
      const currentById = new Map(current.map((job) => [job.id, job]));
      const merged = [];
      const seen = new Set();
      for (const job of visibleStored) {
        seen.add(job.id);
        const existing = currentById.get(job.id);
        if (!existing) {
          merged.push(job);
        } else if (busyIdRef.current === job.id) {
          merged.push(existing);
        } else {
          const incomingTime = Date.parse(job.updatedAt || "");
          const existingTime = Date.parse(existing.updatedAt || "");
          const incomingNewer = Number.isFinite(incomingTime) && (!Number.isFinite(existingTime) || incomingTime > existingTime);
          merged.push(incomingNewer ? job : existing);
        }
      }
      for (const existing of current) {
        if (!seen.has(existing.id) && !removedJobIds.current.has(existing.id)) merged.push(existing);
      }
      return merged;
    });
    setDrafts((current) => {
      const additions = {};
      for (const job of visibleStored) {
        if (!current[job.id]) additions[job.id] = defaultDraft(job);
      }
      return Object.keys(additions).length ? { ...current, ...additions } : current;
    });
  }, []);

  const loadJobs = useCallback(async () => {
    jobsLoadController.current?.abort();
    const controller = new AbortController();
    jobsLoadController.current = controller;
    setQueueState("loading");
    setQueueError("");
    try {
      const storedJobs = await api(API, { signal: controller.signal });
      if (controller.signal.aborted) return;
      if (!Array.isArray(storedJobs)) throw new Error("Saved imports could not be read. Try again.");
      reconcileStoredJobs(storedJobs);
      setQueueState("loaded");
      setQueueError("");
    } catch (requestError) {
      if (controller.signal.aborted) return;
      setQueueState("error");
      setQueueError(requestError.message || "Your saved imports could not be loaded.");
    } finally {
      if (jobsLoadController.current === controller) jobsLoadController.current = null;
    }
  }, [reconcileStoredJobs]);

  useEffect(() => {
    api(CONFIG_API).then((next) => {
      if (typeof next?.ready === "boolean") setSetup((current) => current?.ready ? current : next);
    }).catch((requestError) => setSetup((current) => current?.ready ? current : { ready: false, error: requestError.message }));
    void loadJobs();
    return () => { jobsLoadController.current?.abort(); };
  }, [loadJobs]);

  // Returns a fingerprint of the polled jobs, or null when nothing was applied.
  const refresh = useCallback(async (ids, signal) => {
    try {
      const version = readVersion.current;
      const results = await Promise.all(importPollUrls(API, ids).map((url) => api(url, { signal })));
      if (signal.aborted || mutationRef.current || version !== readVersion.current) return null;
      if (results.some((result) => !Array.isArray(result?.jobs) || !Array.isArray(result?.missing))) {
        throw new Error("Import progress could not be read. Please refresh and try again.");
      }
      const updates = new Map(results.flatMap((result) => result.jobs).filter(isJobRecord).map((job) => [job.id, job]));
      const missingIds = new Set(results.flatMap((result) => result.missing));
      for (const id of missingIds) removedJobIds.current.add(id);
      setJobs((current) => current
        .filter((job) => !missingIds.has(job.id))
        .map((job) => updates.get(job.id) || job));
      if (missingIds.size) {
        setDrafts((current) => {
          let changed = false;
          const next = { ...current };
          for (const id of missingIds) {
            if (id in next) { delete next[id]; changed = true; }
          }
          return changed ? next : current;
        });
        setSelectedReviewId((current) => missingIds.has(current) ? null : current);
        setError(uiErrorMessage("Job not found"));
      }
      return JSON.stringify(ids.map((id) => missingIds.has(id) ? "missing" : updates.get(id) || null));
    } catch (requestError) { if (!signal.aborted) setError(requestError.message); return null; }
  }, []);

  // Keep the timer stable across progress updates, but cancel stale reads when
  // a job enters review or a user action takes ownership of it.
  const pollingIds = JSON.stringify(busyId ? [] : [...new Set([...activeImportJobIds(jobs), ...jobs.filter((job) => isDetectionRetryRunning(job)).map((job) => job.id)])]);
  const syncPolling = useRef(null);
  useLayoutEffect(() => {
    const ids = JSON.parse(pollingIds);
    if (!ids.length) return undefined;
    let controller, timer, delay = POLL_MIN_MS, previous;
    const poll = async () => {
      // A visibility return can replace the controller before this read settles.
      const { signal } = controller;
      const fingerprint = await refresh(ids, signal);
      if (signal.aborted) return;
      delay = nextPollDelay(delay, fingerprint !== null && fingerprint !== previous);
      if (fingerprint !== null) previous = fingerprint;
      // Schedule after completion so a slow request cannot overlap itself.
      timer = setTimeout(poll, delay);
    };
    const stop = () => {
      clearTimeout(timer);
      controller?.abort();
      controller = null;
    };
    syncPolling.current = (paused, visibilityChanged) => {
      if (paused) return stop();
      if (controller) return;
      controller = new AbortController();
      if (visibilityChanged) void poll();
      else timer = setTimeout(poll, delay);
    };
    return () => {
      syncPolling.current = null;
      stop();
    };
  }, [pollingIds, refresh]);

  // An open dialog can trigger cleanup previews. Detection retries have a
  // limited observation window, so keep their whole batch running too.
  useLayoutEffect(() => {
    const sync = syncPolling.current;
    if (!sync) return undefined;
    const paused = () => !open && !hasStartedDetection && document.visibilityState === "hidden";
    const onVisibilityChange = () => sync(paused(), true);
    sync(paused(), false);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [pollingIds, open, hasStartedDetection]);

  const submitFiles = useCallback(async (files) => {
    if (mutationRef.current) return;
    const images = [...files].filter(isImageUpload);
    if (!images.length) return;
    const lifecycle = uploadLifecycle.current;
    let currentSetup = setup;
    if (!currentSetup?.ready) {
      try {
        const refreshed = await api(CONFIG_API);
        if (lifecycle !== uploadLifecycle.current) return;
        if (typeof refreshed?.ready === "boolean") {
          currentSetup = refreshed;
          setSetup(refreshed);
        }
      } catch (requestError) {
        if (lifecycle !== uploadLifecycle.current) return;
        currentSetup = { ready: false, error: requestError.message };
        setSetup(currentSetup);
      }
      if (mutationRef.current || !currentSetup?.ready) { setOpen(true); return; }
    }
    const batch = images.map((file) => {
      const isHeic = /image\/hei[cf]/i.test(file.type) || /\.hei[cf]$/i.test(file.name);
      const previewUrl = isHeic ? null : URL.createObjectURL(file);
      if (previewUrl) uploadPreviews.current.add(previewUrl);
      return { id: crypto.randomUUID(), file, name: file.name, previewUrl, status: "Waiting to upload" };
    });
    uploadingRef.current += 1;
    readVersion.current += 1;
    setUploads((current) => [...current, ...batch]);
    setDragging(false); setError(""); setOpen(true);
    for (const upload of batch) {
      if (lifecycle !== uploadLifecycle.current) break;
      const { file, id } = upload;
      try {
        setUploads((current) => current.map((item) => item.id === id ? { ...item, status: "Preparing image" } : item));
        const prepared = await prepareUploadImage(file);
        if (lifecycle !== uploadLifecycle.current) break;
        const previewUrl = URL.createObjectURL(prepared.blob);
        uploadPreviews.current.add(previewUrl);
        const imageDataUrl = prepared.dataUrl;
        setUploads((current) => current.map((item) => item.id === id ? { ...item, previewUrl, status: "Uploading and checking image…" } : item));
        const result = await api(API, { method: "POST", body: JSON.stringify({ imageDataUrl, metadata: { name: file.name.replace(/\.[^.]+$/, "") } }) });
        if (lifecycle !== uploadLifecycle.current) break;
        const createdJobs = Array.isArray(result.jobs) ? result.jobs : isJobRecord(result) ? [result] : [];
        if (!createdJobs.length && result.noClothingDetected) {
          setUndetected((current) => [...current, {
            id: crypto.randomUUID(),
            name: file.name,
            text: "No clothing detected",
            detail: `We couldn’t find a distinct wearable item in ${file.name}. Try Sol or choose a clearer image.`,
            imageDataUrl,
            metadata: { name: file.name.replace(/\.[^.]+$/, "") },
          }]);
          setOpen(true);
          continue;
        }
        if (!createdJobs.length || createdJobs.some((job) => !isJobRecord(job))) {
          throw new Error("This import response could not be read. Please refresh and try again.");
        }
        for (const job of createdJobs) removedJobIds.current.delete(job.id);
        setJobs((current) => [...current, ...createdJobs]);
        setDrafts((current) => ({ ...current, ...Object.fromEntries(createdJobs.map((job) => [job.id, defaultDraft(job)])) }));
      } catch (requestError) { if (lifecycle === uploadLifecycle.current) { setError(`${file.name}: ${requestError.message}`); setOpen(true); } }
      finally {
        if (lifecycle === uploadLifecycle.current) setUploads((current) => current.filter((item) => item.id !== id));
      }
    }
    uploadingRef.current -= 1;
  }, [setup]);

  useEffect(() => {
    let depth = 0;
    const onDragEnter = (event) => { if (![...event.dataTransfer.types].includes("Files")) return; event.preventDefault(); depth += 1; setDragging(true); };
    const onDragOver = (event) => { if ([...event.dataTransfer.types].includes("Files")) event.preventDefault(); };
    const onDragLeave = (event) => { event.preventDefault(); depth = Math.max(0, depth - 1); if (!depth) setDragging(false); };
    const onDrop = (event) => { event.preventDefault(); depth = 0; setDragging(false); submitFiles(event.dataTransfer.files); };
    const onPaste = (event) => {
      if (event.target instanceof Element && event.target.closest('input, textarea, [contenteditable]:not([contenteditable="false"])')) return;
      const files = [...(event.clipboardData?.files || [])];
      if (files.some(isImageUpload)) { event.preventDefault(); submitFiles(files); }
    };
    window.addEventListener("dragenter", onDragEnter); window.addEventListener("dragover", onDragOver); window.addEventListener("dragleave", onDragLeave); window.addEventListener("drop", onDrop); window.addEventListener("paste", onPaste);
    return () => { window.removeEventListener("dragenter", onDragEnter); window.removeEventListener("dragover", onDragOver); window.removeEventListener("dragleave", onDragLeave); window.removeEventListener("drop", onDrop); window.removeEventListener("paste", onPaste); };
  }, [submitFiles]);

  const beginMutation = (id) => {
    if (mutationRef.current || uploadingRef.current) return false;
    mutationRef.current = true;
    readVersion.current += 1;
    setBusyId(id); setError("");
    return true;
  };
  const endMutation = () => { mutationRef.current = false; setBusyId(null); };

  const importWebsite = async (url, { clearInput = false } = {}) => {
    if (!setup?.ready || !url || !beginMutation("website")) return;
    const lifecycle = uploadLifecycle.current;
    try {
      const result = await api(API, { method: "POST", body: JSON.stringify({ websiteUrl: url }) });
      if (lifecycle !== uploadLifecycle.current) return;
      const createdJobs = Array.isArray(result.jobs) ? result.jobs : [];
      if (!createdJobs.length) {
        setError("We couldn’t identify the product in this website’s photo. Try another product link or upload a clearer photo.");
        return;
      }
      if (createdJobs.some((job) => !isJobRecord(job))) {
        throw new Error("This import response could not be read. Please refresh and try again.");
      }
      for (const job of createdJobs) removedJobIds.current.delete(job.id);
      setJobs((current) => [...current, ...createdJobs]);
      setDrafts((current) => ({ ...current, ...Object.fromEntries(createdJobs.map((job) => [job.id, defaultDraft(job)])) }));
      setSelectedReviewId(createdJobs[0].id);
      if (clearInput) setWebsiteUrl("");
    } catch (requestError) { if (lifecycle === uploadLifecycle.current) setError(requestError.message); }
    finally { if (lifecycle === uploadLifecycle.current) endMutation(); }
  };
  const submitWebsite = (event) => {
    event.preventDefault();
    void importWebsite(websiteUrl.trim(), { clearInput: true });
  };

  useEffect(() => {
    if (purchaseRequest) setOpen(true);
  }, [purchaseRequest]);

  // A piece bought from Shopping starts once setup and the existing queue have
  // loaded, so the new job joins the queue instead of hiding stored jobs.
  useEffect(() => {
    if (!purchaseRequest || !setup || !jobsLoaded || handledPurchase.current === purchaseRequest.id) return;
    handledPurchase.current = purchaseRequest.id;
    onPurchaseHandled?.();
    setOpen(true);
    if (!setup.ready) return;
    if (purchaseRequest.websiteUrl) void importWebsite(purchaseRequest.websiteUrl);
    else if (purchaseRequest.file) void submitFiles([purchaseRequest.file]);
    // importWebsite reads this render's setup, which is already a dependency.
  }, [purchaseRequest, setup, jobsLoaded, submitFiles, onPurchaseHandled]);

  const performDetection = async (job, action, body) => {
    if (!beginMutation(job.id)) return;
    if (action === "retry") setDetectionBusyId(job.id);
    let shouldReload = false;
    try {
      const updated = await api(`${API}/${job.id}/detection/${action}`, { method: "POST", body: JSON.stringify(body) });
      if (!isJobRecord(updated) || updated.id !== job.id) {
        throw Object.assign(new Error("This import response could not be read. Please refresh and try again."), { uncertain: true });
      }
      setJobs((current) => current.map((item) => item.id === job.id ? updated : item));
      if (action === "accept") {
        setDrafts((current) => ({ ...current, [job.id]: defaultDraft(updated) }));
        setImageChoices((current) => ({ ...current, [job.id]: updated.canUseOriginal ? "original" : "extract" }));
      }
      setSelectedReviewId(job.id);
    } catch (requestError) {
      setError(requestError.message);
      if (requestError.status === 409 || requestError.uncertain) shouldReload = true;
    }
    finally {
      setDetectionBusyId(null);
      endMutation();
      if (shouldReload) void refresh([job.id], new AbortController().signal);
    }
  };

  const dismissUndetected = (id) => setUndetected((current) => current.filter((item) => item.id !== id));

  const retryUndetected = async (item) => {
    if (!item?.imageDataUrl || !beginMutation(`undetected:${item.id}`)) return;
    setDetectionBusyId(`undetected:${item.id}`);
    try {
      const result = await api(API, { method: "POST", body: JSON.stringify({ imageDataUrl: item.imageDataUrl, metadata: item.metadata, detectionModel: "sol" }) });
      const createdJobs = Array.isArray(result.jobs) ? result.jobs : isJobRecord(result) ? [result] : [];
      if (!createdJobs.length && result.noClothingDetected) {
        setUndetected((current) => current.map((entry) => entry.id === item.id
          ? { ...entry, detail: `Sol couldn’t find a distinct wearable item in ${item.name} either. Try a clearer image, or retry if you want another check.` }
          : entry));
      } else if (createdJobs.length && createdJobs.every(isJobRecord)) {
        for (const job of createdJobs) removedJobIds.current.delete(job.id);
        setJobs((current) => [...current, ...createdJobs]);
        setDrafts((current) => ({ ...current, ...Object.fromEntries(createdJobs.map((job) => [job.id, defaultDraft(job)])) }));
        setSelectedReviewId(createdJobs[0]?.id || null);
        setUndetected((current) => current.filter((entry) => entry.id !== item.id));
      } else {
        throw new Error("This import response could not be read. Please refresh and try again.");
      }
    } catch (requestError) { setError(requestError.message); }
    finally { setDetectionBusyId(null); endMutation(); }
  };

  const perform = async (job, stage, action, prompt = "", marked = undefined) => {
    if (action === "regenerate" && croppingJobId === job.id) return;
    if (!beginMutation(job.id)) return;
    const modelReferenceId = referenceChoices[job.id] || job.modelReferenceId || "default";
    let shouldReload = false;
    try {
      if (stage === "garment" && action === "approve") {
        const draft = drafts[job.id];
        const metadata = { ...draft, secondaryColor: draft.secondaryColor || null, tags: draft.tags.split(",").map((tag) => tag.trim()).filter(Boolean) };
        const updated = await api(`${API}/${job.id}/stages/garment/approve`, {
          method: "POST",
          body: JSON.stringify({ metadata, modelReferenceId, previewUrl: job.stages.garment.assetUrl }),
        });
        if (!isJobRecord(updated) || updated.id !== job.id || updated.stages.garment?.status !== "approved") {
          throw Object.assign(new Error("This import response could not be read. Please refresh and try again."), { uncertain: true });
        }
        const garmentPath = `/api/import/library/import-${job.id}-garment.png`;
        onGarmentApproved?.(updated.libraryItem || { id: `import-${job.id}`, ...metadata, image: garmentPath, thumbnail: garmentPath, modeledImage: null, palette: [metadata.color, metadata.secondaryColor].filter(Boolean), importJobId: job.id, ...(job.websiteSource ? { websiteSource: job.websiteSource } : {}) });
        setJobs((current) => current.map((item) => item.id === job.id ? updated : item));
      } else {
        let originalInput;
        if (action === "use-original") {
          cutoutController.current = new AbortController();
          originalInput = { ...await prepareOriginalCutout(job.originalAssetUrl, { onProgress: setCutoutProgress, signal: cutoutController.current.signal }), confirmOriginal: true };
          cutoutController.current = null;
          setCutoutProgress("");
        }
        const stageBody = originalInput
          ? JSON.stringify(originalInput)
          : stage === "crop" && action === "approve"
            ? JSON.stringify({ tidyGarment: imageChoices[job.id] === "tidy" })
            : stage === "modeled" && (action === "approve" || action === "reject")
              ? JSON.stringify({ previewUrl: job.stages.modeled.assetUrl, generationId: job.generationId || null })
              : action === "regenerate"
                ? JSON.stringify({ prompt, ...(stage === "modeled" ? { modelReferenceId } : {}), ...marked })
                : undefined;
        const updated = await api(`${API}/${job.id}/stages/${stage}/${action}`, { method: "POST", body: stageBody });
        if (!isJobRecord(updated) || updated.id !== job.id
          || (stage === "modeled" && action === "approve" && updated.stages.modeled?.status !== "approved" && updated.status !== "complete")) {
          throw Object.assign(new Error("This import response could not be read. Please refresh and try again."), { uncertain: true });
        }
        const removeFromQueue = action === "reject" || (stage === "modeled" && action === "approve");
        const remainingJobs = removeFromQueue ? jobs.filter((item) => item.id !== job.id) : null;
        if (removeFromQueue) removedJobIds.current.add(job.id);
        setJobs((current) => removeFromQueue ? current.filter((item) => item.id !== job.id) : current.map((item) => item.id === job.id ? updated : item));
        if (removeFromQueue) {
          setDrafts((current) => Object.fromEntries(Object.entries(current).filter(([id]) => id !== job.id)));
          setSelectedReviewId(null);
          if (!remainingJobs.length && !uploads.length) setOpen(false);
        }
        if (action === "regenerate") setRegenerationPrompts((current) => ({ ...current, [`${job.id}:${stage}`]: "" }));
        if (stage === "modeled" && action === "approve") onModeledApproved?.(job.id, updated.libraryItem?.modeledImage || `/api/import/library/import-${job.id}-modeled.png`, updated.libraryItem);
      }
    } catch (requestError) {
      if (requestError.name !== "AbortError") setError(requestError.message);
      if (requestError.status === 409 || requestError.uncertain) shouldReload = true;
    }
    finally {
      cutoutController.current = null;
      setCutoutProgress("");
      endMutation();
      if (shouldReload) void refresh([job.id], new AbortController().signal);
    }
  };

  const uploadModeled = async (job, image) => {
    if (!beginMutation(job.id)) {
      setError("Another import action is in progress. Try uploading your crop again once it finishes.");
      return false;
    }
    let shouldReload = false;
    try {
      const updated = await api(`${API}/${job.id}/stages/modeled/upload`, { method: "POST", body: JSON.stringify(image) });
      if (!isJobRecord(updated) || updated.id !== job.id) {
        throw Object.assign(new Error("This import response could not be read. Please refresh and try again."), { uncertain: true });
      }
      setJobs((current) => current.map((item) => item.id === job.id ? updated : item));
      setSelectedReviewId(job.id);
      return true;
    } catch (requestError) {
      setError(requestError.message);
      if (requestError.status === 409 || requestError.uncertain) shouldReload = true;
      return false;
    }
    finally {
      endMutation();
      if (shouldReload) void refresh([job.id], new AbortController().signal);
    }
  };

  const performCleanup = async (job, action, requestedTolerance) => {
    if (!beginMutation(job.id)) return;
    let shouldReload = false;
    try {
      if (requestedTolerance === "auto") {
        action = "auto";
        setCleanupTolerances(current => { const next = { ...current }; delete next[job.id]; return next; });
      }
      const tolerance = requestedTolerance === "auto" ? undefined : requestedTolerance ?? cleanupTolerances[job.id] ?? job.stages?.garment?.cleanupTolerance ?? 46;
      const updated = await api(`${API}/${job.id}/stages/garment/cleanup-${action}`, { method: "POST", body: JSON.stringify({ tolerance, ...(action === "accept" ? { previewUrl: job.stages.garment.cleanupPreviewUrl } : {}) }) });
      if (!isJobRecord(updated) || updated.id !== job.id) {
        throw Object.assign(new Error("This import response could not be read. Please refresh and try again."), { uncertain: true });
      }
      setJobs((current) => current.map((item) => item.id === job.id ? updated : item));
      setSelectedReviewId(job.id);
    } catch (requestError) {
      setError(requestError.message);
      if (requestError.status === 409 || requestError.uncertain) shouldReload = true;
    }
    finally {
      endMutation();
      if (shouldReload) void refresh([job.id], new AbortController().signal);
    }
  };

  const deleteJob = async (job) => {
    if (!beginMutation(job.id)) return;
    try {
      await api(`${API}/${job.id}`, { method: "DELETE" });
      removedJobIds.current.add(job.id);
      const remaining = jobs.filter((item) => item.id !== job.id);
      setJobs(remaining);
      setDrafts((current) => Object.fromEntries(Object.entries(current).filter(([id]) => id !== job.id)));
      if (selectedReviewId === job.id) setSelectedReviewId(null);
      if (!remaining.length && !uploads.length) setOpen(false);
    } catch (requestError) { setError(requestError.message); }
    finally { endMutation(); }
  };

  const selectReview = (id) => {
    setSelectedReviewId(id);
    setOpen(true);
    panelRef.current?.scrollTo({ top: 0, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  };

  const active = jobs[jobs.length - 1];
  const setupRequired = setup?.ready === false;
  const undetectedSummary = undetected.length
    ? { tone: "complete", text: undetected.length === 1 ? "No clothing detected" : `${undetected.length} photos had no clothing detected` }
    : null;
  const jobStatus = active ? deriveStatus(active) : undetectedSummary;
  const activeStatus = setupRequired ? { tone: "error", text: "Setup required" } : busyId === "website" ? { tone: "processing", text: "Importing product…" } : uploads.length ? { tone: "processing", text: uploads.length === 1 ? "Adding image…" : `Adding ${uploads.length} images…` } : (error || queueError) ? { tone: "error", text: "Import needs attention" } : jobStatus;
  const readyCount = jobs.filter((job) => deriveStatus(job).tone === "ready").length;
  const selectedReviewJob = jobs.find((job) => job.id === selectedReviewId && (reviewStageFor(job) || hasCleanupFailure(job)));
  const reviewJob = selectedReviewJob || jobs.find((job) => reviewStageFor(job)) || jobs.find((job) => hasCleanupFailure(job)) || active;
  const reviewStage = reviewJob ? reviewStageFor(reviewJob) : null;
  const reviewStatus = reviewJob ? deriveStatus(reviewJob) : jobStatus;
  const hasImportActivity = Boolean(uploads.length || jobs.length || undetected.length || error || queueError || setupRequired || busyId === "website");

  return (
    <>
      <input ref={inputRef} type="file" accept={IMAGE_ACCEPT} aria-label="Choose wardrobe images" multiple hidden disabled={!setup?.ready || Boolean(busyId)} onChange={(event) => { submitFiles(event.target.files); event.target.value = ""; }} />
      <div className="import-drop-overlay" data-active={dragging && !setupRequired} aria-hidden={!dragging || setupRequired}><div className="import-drop-target is-over"><UploadSimple size={34} weight="light" /><h2>Drop clothing images here</h2><p>Add a product photo or a full outfit. You’ll review each item before saving it.</p></div></div>
      {traySlot ? createPortal(<aside className={`import-tray${hasImportActivity ? " is-expanded" : ""}`} aria-label="Wardrobe imports">
        <button className="import-tray__button" type="button" onClick={() => setOpen(true)} aria-label={setupRequired ? "Open setup instructions" : hasImportActivity ? "Open import progress" : "Add clothes"}>{activeStatus?.tone === "processing" ? <SpinnerGap size={19} className="import-spinner" /> : activeStatus?.tone === "error" ? <WarningCircle size={19} /> : readyCount ? <span>{readyCount}</span> : undetected.length ? <X size={18} /> : <Plus size={19} />}</button>
        <div className="import-tray__actions">{(uploads[0]?.previewUrl || (!uploads.length && active)) && <OptimizedImage className="import-tray__preview" sizes="80px" src={uploads[0]?.previewUrl || active?.stages?.garment?.assetUrl || active?.stages?.garment?.failedAssetUrl || active?.stages?.crop?.assetUrl || active?.originalAssetUrl} alt="" />}<span className="import-tray__label" role="status">{activeStatus?.text || "Add clothes"}</span>{!setupRequired && <button className="import-icon-button" type="button" disabled={Boolean(busyId)} onClick={() => inputRef.current?.click()} aria-label="Choose images"><UploadSimple size={17} /></button>}</div>
      </aside>, traySlot) : null}
      <dialog ref={dialogRef} className="import-popover-backdrop" aria-labelledby="import-title"
        onCancel={(event) => { event.preventDefault(); setOpen(false); }}
        onMouseDown={(event) => { if (event.target === event.currentTarget) setOpen(false); }}
        onKeyDown={(event) => {
          if (event.key === "Escape") { event.stopPropagation(); return; }
          trapDialogTab(event);
        }}>
        <section ref={panelRef} className="import-popover">
          <header className="import-popover__header"><div><p className="import-popover__eyebrow">{reviewJob?.modeledReplacement ? "Modelled photo" : "Wardrobe import"}</p><h2 className="import-popover__title" id="import-title">{uploads.length ? activeStatus.text : reviewJob && hasCleanupFailure(reviewJob) ? "Review garment edges" : reviewJob?.stages?.modeled?.status === "ready" ? "Create a modelled photo" : readyCount ? `${readyCount} ready for review` : activeStatus?.tone === "error" ? "Import needs attention" : jobs.length ? "Preparing new pieces" : undetectedSummary?.text || "Add to your wardrobe"}</h2></div><button ref={closeRef} className="import-icon-button" type="button" onClick={() => setOpen(false)} aria-label="Close import progress"><X size={20} /></button></header>
          <div className="import-popover__body">
          {queueError && <div className="import-detection-retry" role="alert">
            <p className="import-status is-error">{uiErrorMessage(queueError, "Your saved imports could not be loaded.")}</p>
            <button className="import-button" type="button" disabled={queueState === "loading"} onClick={() => void loadJobs()}><ArrowCounterClockwise size={14} /> {queueState === "loading" ? "Loading saved imports…" : "Retry loading queue"}</button>
          </div>}
          {!setupRequired && <form className="import-website-form" onSubmit={submitWebsite} aria-busy={busyId === "website"}>
            <div className="import-field"><label htmlFor="import-website-url">Import from a website</label><div className="import-website-input"><input id="import-website-url" type="url" required placeholder="https://shop.com/product" value={websiteUrl} onChange={(event) => setWebsiteUrl(event.target.value)} disabled={!setup?.ready || Boolean(busyId) || uploads.length > 0} aria-describedby="import-website-help" /><button className="import-button" type="submit" disabled={!setup?.ready || Boolean(busyId) || uploads.length > 0 || !websiteUrl.trim()}>{busyId === "website" ? <SpinnerGap size={16} className="import-spinner" /> : <LinkSimple size={16} />} {busyId === "website" ? "Importing…" : "Import link"}</button></div></div>
            <p className="import-card__detail" id="import-website-help">Paste a product link to import its photo and details, then review the cutout and modelled shot.</p>
            {busyId === "website" && <p className="import-card__detail" role="status">Reading the product page and checking its photo…</p>}
          </form>}
          {uploads.length > 0 && <div className="import-upload-list" aria-label="Images being added" aria-busy="true">
            {uploads.map((upload) => <div className="import-upload" key={upload.id}>
              {upload.previewUrl ? <OptimizedImage className="import-upload__preview" src={upload.previewUrl} alt="" /> : <div className="import-upload__preview" aria-hidden="true" />}
              <div className="import-upload__body"><p className="import-upload__name" title={upload.name}>{upload.name}</p><p className="import-card__detail" role="status">{upload.status}</p><div className="import-progress" aria-hidden="true"><div className="import-progress__track"><div className="import-progress__bar" /></div></div></div>
              <SpinnerGap size={20} className="import-spinner" aria-hidden="true" />
            </div>)}
          </div>}
          {cutoutProgress && <div className="import-cutout-progress" role="status" aria-live="polite"><SpinnerGap size={18} className="import-spinner" /><span>{cutoutProgress}</span><button className="import-button" onClick={() => cutoutController.current?.abort()}>Cancel</button></div>}
          {openingModeled && <p className="import-card__detail" role="status"><SpinnerGap size={16} className="import-spinner" /> Opening modelled photo…</p>}
          {openingModeled ? null : !jobs.length ? uploads.length ? null : setupRequired ? <div className="import-drop-target import-setup-warning"><WarningCircle size={30} /><h2>Imports aren’t available yet</h2><p>{setup.error ? uiErrorMessage(setup.error, "Import settings couldn’t be loaded. Refresh to try again.") : !setup.hasModelReference ? "A reference photo is needed to create modelled photos. Add one in Setup & guide, then refresh." : "The image service needs attention before you can add clothes. Try refreshing in a moment."}</p><button className="import-button" type="button" onClick={refreshReferences}>Refresh</button>{onOpenSetup && <button className="import-button" type="button" onClick={() => { setOpen(false); onOpenSetup(); }}>Setup & guide</button>}</div> : <div className="import-drop-target"><UploadSimple size={28} /><h2>{undetected.length || error ? "Try another image" : "Choose or paste an image"}</h2><p>{undetected.length === 1 ? undetected[0].detail : undetected.length > 1 ? `${undetected.length} photos had no distinct wearable item detected. Retry any of them with Sol below or choose a clearer image.` : "We’ll isolate each clothing item, suggest its details, and hold everything for your approval."}</p><button className="import-button import-button--primary" disabled={!setup?.ready || Boolean(busyId)} onClick={() => inputRef.current?.click()}>Choose images</button></div> : (
            <>
              <div className={`import-progress${reviewStatus?.tone !== "processing" ? " is-reviewing" : ""}`}><div className="import-progress__meta"><span>{reviewStatus?.text}</span><span>{jobs.length} {jobs.length === 1 ? "item" : "items"}</span></div>{reviewStatus?.tone === "processing" && <div className="import-progress__track"><div className="import-progress__bar" /></div>}</div>
              {reviewJob && reviewStage ? <ReviewEditor imageChecksReady={setup?.imageChecks?.ready} active={open} cleanupEditor={reviewStage === "garment" && reviewJob.stages.garment.cleanupSourceUrl && !reviewJob.stages.garment.cleanupMode?.startsWith("native-transparent-") ? <CleanupEditor active={open} key={reviewJob.id} job={reviewJob} tolerance={cleanupTolerances[reviewJob.id] ?? reviewJob.stages.garment.cleanupTolerance ?? 46} setTolerance={(tolerance) => setCleanupTolerances(current => ({ ...current, [reviewJob.id]: tolerance }))} busy={Boolean(busyId) || uploads.length > 0} onPreview={tolerance => performCleanup(reviewJob, "preview", tolerance)} onAccept={() => performCleanup(reviewJob, "accept")} /> : null} job={reviewJob} stage={reviewStage} references={setup?.modelReferences || []} selectedReference={referenceChoices[reviewJob.id] || reviewJob.modelReferenceId || "default"} setSelectedReference={(id) => setReferenceChoices((current) => ({ ...current, [reviewJob.id]: id }))} refreshReferences={refreshReferences} imageChoice={imageChoices[reviewJob.id] || (reviewJob.canUseOriginal ? "original" : "extract")} setImageChoice={(choice) => setImageChoices((current) => ({ ...current, [reviewJob.id]: choice }))} draft={drafts[reviewJob.id] || defaultDraft(reviewJob)} setDraft={(draft) => setDrafts((current) => ({ ...current, [reviewJob.id]: draft }))} regenPrompt={regenerationPrompts[`${reviewJob.id}:${reviewStage}`] || ""} setRegenPrompt={(prompt) => setRegenerationPrompts((current) => ({ ...current, [`${reviewJob.id}:${reviewStage}`]: prompt }))} busy={Boolean(busyId) || uploads.length > 0} onAction={(action, prompt, marked) => perform(reviewJob, reviewStage, action, prompt, marked)} detectionBusy={detectionBusyId === reviewJob.id} onDetectionAction={(action, body) => performDetection(reviewJob, action, body)} onUpload={(image) => uploadModeled(reviewJob, image)} onCroppingChange={handleCroppingChange} /> : reviewJob && hasCleanupFailure(reviewJob) ? <CleanupEditor active={open} key={reviewJob.id} job={reviewJob} tolerance={cleanupTolerances[reviewJob.id] ?? reviewJob.stages.garment.cleanupTolerance ?? 46} setTolerance={(tolerance) => setCleanupTolerances((current) => ({ ...current, [reviewJob.id]: tolerance }))} busy={Boolean(busyId) || uploads.length > 0} onPreview={(tolerance) => performCleanup(reviewJob, "preview", tolerance)} onAccept={() => performCleanup(reviewJob, "accept")} /> : null}
              <div className="import-card-list">{jobs.map((job) => { const status = deriveStatus(job); const itemName = drafts[job.id]?.name || job.metadata?.name || "New piece"; const failedStage = job.stages?.garment?.status === "failed" ? "garment" : job.stages?.modeled?.status === "failed" ? "modeled" : null; const cropLocked = croppingJobId === job.id; return <article className={`import-card is-${status.tone}${reviewJob?.id === job.id ? " is-selected" : ""}`} key={job.id}><OptimizedImage className="import-card__image" sizes="96px" src={job.stages?.garment?.assetUrl || job.stages?.garment?.failedAssetUrl || job.stages?.crop?.assetUrl || job.originalAssetUrl} alt="" /><div className="import-card__body"><h3 className="import-card__title">{itemName}</h3><p className="import-card__detail import-card__detail--status" data-tone={status.tone}>{status.tone === "error" ? uiErrorMessage(status.detail) : status.text}</p></div><div className="import-card__actions">{status.tone === "ready" && <button className="import-button import-card__review" onClick={() => selectReview(job.id)} aria-label={`Review ${itemName}`}>Review</button>}{failedStage && <><button className="import-button import-card__retry" disabled={Boolean(busyId) || uploads.length > 0 || cropLocked} onClick={() => perform(job, failedStage, "regenerate", "")}><ArrowCounterClockwise size={14} /> Retry</button><CopyPrompt prompt={job.stages[failedStage]?.generationPrompt} className="import-button" disabled={Boolean(busyId) || uploads.length > 0 || cropLocked} />{(failedStage === "modeled" || hasCleanupFailure(job)) && <button className="import-button" onClick={() => selectReview(job.id)}>Review</button>}</>}<button className="import-icon-button import-card__delete" disabled={Boolean(busyId) || uploads.length > 0} onClick={() => deleteJob(job)} aria-label={`Delete ${itemName} from import queue`}><Trash size={16} /></button></div></article>; })}</div>
              <div className="import-actions"><button className="import-button" disabled={Boolean(busyId)} onClick={() => inputRef.current?.click()}><Plus size={14} /> Add another</button></div>
            </>
          )}
          {undetected.map((item) => {
            const retryingItem = detectionBusyId === `undetected:${item.id}`;
            return <div className="import-detection-retry import-undetected-retry" key={item.id} data-undetected-name={item.name}>
              {(jobs.length > 0 || undetected.length > 1) && <p className="import-card__detail">{item.detail}</p>}
              <div className="import-actions">
                <button className="import-button" type="button" disabled={Boolean(busyId) || uploads.length > 0 || !setup?.ready} onClick={() => retryUndetected(item)}>{retryingItem ? <SpinnerGap size={14} className="import-spinner" /> : <ArrowCounterClockwise size={14} />} {retryingItem ? "Checking with Sol…" : "Retry with Sol"}</button>
                <button className="import-button" type="button" disabled={Boolean(busyId)} onClick={() => dismissUndetected(item.id)}>Dismiss</button>
              </div>
              <p className="import-card__detail" role={retryingItem ? "status" : undefined}>{retryingItem ? "Checking the same uploaded image. Results will be ready for review." : "Check the same image with Sol. Uses paid credits; any detected items come back for your review."}</p>
            </div>;
          })}
          {error && <p className="import-status is-error" role="alert">{uiErrorMessage(error)}</p>}
          </div>
        </section>
      </dialog>
    </>
  );
}
