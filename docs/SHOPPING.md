# Shopping assistant

Open **Shopping** or `/shopping` to find gaps in your wardrobe or assess a particular piece before buying it.

Analysis uses `OPENAI_VISION_MODEL`, the prepared photo, selected reference, notes and labelled wardrobe image sheets. It includes current wardrobe edits and deletions from the selected store. An API key, reference and readable wardrobe images are required. Requests are never automatically retried. Shopping does not persist its drafts/results; they survive tab switches within the app but not page reloads. To keep a piece you bought, see [Add a purchase to your wardrobe](#add-a-purchase-to-your-wardrobe).

## What's missing?

Expand **What’s missing?** (collapsed by default). **Find my gaps** suggests up to three useful additions, with a short explanation, styling notes and the owned pieces to wear them with. It compares the saved wardrobe photos and details, avoids near-duplicates, and can return fewer suggestions when no clear gap stands out. At least three readable pieces and an API key are required; no shopping upload or person reference is needed. It runs only when requested and uses the same text-analysis quota as other Shopping checks. Suggestions remain through tab switches and are hidden when the wardrobe changes until you refresh them.

## Check a piece

To assess a particular piece, import a product link or choose/drop/paste a listing screenshot or garment photo, select a model reference, and optionally add the occasion, price or fit you have in mind. **Check this piece** returns a recommendation, styling considerations, overlap and combinations with owned pieces. Unclear evidence may produce **A closer look is needed**; photographs alone cannot establish exact sizing, fabric quality or value.

### Try it on

Once a piece is added, **Try it on** creates a quick picture of your selected model reference wearing it. It's separate from **Check this piece**: it runs only when you choose it, makes one paid image request and works before or after a check. The preview stays in the browser, is never saved and has no effect on the recommendation. Changing the photo or reference removes it.

It's a rough preview for colour and styling. It can't show size or fit, and details may differ from the real piece. It uses a faster image model than the rest of the app; see [Configuration](CONFIGURATION.md). Previews count towards the hosted daily image limit, but aren't included in [generation telemetry](GENERATION_TELEMETRY.md).

### Import a product link

Paste an individual retailer product link into **Product URL** and choose **Import link**. Shopping previews the product photo, available details and source link. Check that the photo shows the intended garment and colour, especially on pages with several variants or a model wearing multiple pieces. Add your own questions separately in the notes, then choose **Check this piece** when ready.

Importing a link does not run an AI assessment, spend model credits or add anything to your wardrobe. The preview remains a Shopping draft; replacing or removing its photo also removes the associated retailer details. Product details help identify the candidate during the assessment and are treated as retailer claims, not verified facts.

This uses the same public-page reader as [wardrobe website imports](IMPORTING.md#import-from-a-website): JSON-LD product data with Open Graph/Twitter fallbacks, one product per page, and public HTTP(S) requests with time, size and redirect limits. It does not log in or execute page JavaScript. If a retailer blocks access or its product/photo is ambiguous or unavailable, try another product link or upload a screenshot. A failed link import keeps any photo already selected.

### Add a purchase to your wardrobe

Once a piece is added, **Bought it? → Add to wardrobe** opens the Wardrobe and starts an ordinary [wardrobe import](IMPORTING.md) of it, so you review the crop, cutout, details and modelled photo before anything is saved. It doesn't need a check first. An imported product link is read again so the saved item keeps its source link and retailer details; an uploaded photo is sent as the original file rather than Shopping's smaller copy. The import uses the usual paid detection and generation requests. The Shopping draft is kept, so you can go back to it.

### Visual overlap

Optional visual overlap adds owned-piece photos with separate **Silhouette**, **Colour/pattern** and **Styling possibilities** judgements to **Anything similar?** after **Check this piece**. The assistant shortlists up to three possibilities, then Decisions compares their individual cutouts with the uploaded candidate. Similar silhouettes can coexist with different colours or styling possibilities. Decisions then chooses the advisory recommendation from the candidate, selected reference, all owned contact sheets and the structured comparisons; the assistant explains that fixed verdict afterwards. Failed or uncertain verdict checks stay **Unclear**. Other owned pieces are not compared individually. Enable the additional server flag described in [Hosting](HOSTING.md#optional-decisions-features); it is off by default.

With visual overlap enabled, Shopping extracts garment-identification facts and concrete intended uses from non-empty notes before evaluating practical value. Enthusiasm and purchase restraint inform the explanation. A **Little practical wardrobe value** result can still acknowledge enjoyment as a reason to buy. Non-empty notes add one text-only analysis call. See the [framing evaluation](https://github.com/eyeb0l/wardrobe/blob/47649bb/docs/SHOPPING_FRAMING_EVALUATION.md) for observed behaviour and limits.

## Upload preparation

Shopping accepts the same source formats and limits as [imports](IMPORTING.md#upload-preparation), but always prepares uploaded photos as a JPEG locally at a maximum 1,600-pixel edge and under 2 MB, removing embedded metadata such as EXIF location. HEIC uses native decoding when available and a lazily loaded local decoder otherwise. The server validates and normalises the image again. Website photos are prepared on the server to the same JPEG size limits before previewing.
