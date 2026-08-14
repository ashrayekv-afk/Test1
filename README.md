# NKPI Browser Pentacam Extractor — Version 2.0

A static, no-install browser tool that converts standard Continuum Pentacam ZIP exports into the deidentified JSON accepted by the NKPI Streamlit calculator.

## Why Version 2.0 is different

Version 2.0 uses a deliberately small, deterministic extraction pipeline rather than full-page or repeated generic OCR:

- Opens only the standard `-0006` Topometric/KC-Staging page.
- Opens only the standard `-0011` Belin/Ambrósio page.
- Uses `-0013` only for optional source-page review.
- Reads A and B from their exact KC-Staging value fields.
- Cross-checks C in the KC-Staging ABC field, the duplicate Topometric thinnest-pachymetry field, and the Belin panel.
- Cross-checks Kmax between Topometric/KC-Staging and Belin/Ambrósio.
- Reads BAD-D from the exact final D box using two color-independent polarities.
- Reads the printed ARTmax and cross-checks it against `C ÷ PPImax`.
- Uses two browser OCR workers so OD and OS can be processed in parallel.
- Runs targeted fallback OCR only when a primary field cannot be parsed.

## Required Continuum download setting

For the fast workflow, leave **Anonymize Filenames OFF** when downloading the exam. The original ZIP and images remain in local browser memory and are not included in the exported JSON.

The archive must contain standard filenames such as:

```text
20260811114706.PdfReport.0000-0006.jpg
20260811114706.PdfReport.0000-0011.jpg
```

## Deploy with GitHub Pages

Upload these five files to the repository root:

- `index.html`
- `styles.css`
- `app.js`
- `README.md`
- `PRIVACY.md`

Then open **Settings → Pages** and select:

- Source: **Deploy from a branch**
- Branch: **main**
- Folder: **/(root)**

## Clinic workflow

1. Keep the browser extractor tab open so the OCR workers remain loaded.
2. Download the Continuum ZIP with JPEG selected and filename anonymization off.
3. Select baseline or longitudinal mode.
4. Upload one ZIP or the earlier/later ZIP pair.
5. Review the six extracted values for OD and OS.
6. Open the extraction cross-check dropdown when needed.
7. Open the full local source-page preview when needed.
8. Confirm the values.
9. Copy or download the deidentified JSON.
10. Paste/upload only the JSON to the Streamlit NKPI calculator.

## Exported JSON excludes

- Patient name
- MRN / patient ID
- Date of birth
- Exact exam date and time
- Original ZIP and JPG filenames
- Pentacam report images

For longitudinal cases, only the interval in days is exported.

## Important

This is a research prototype. Every value remains editable and must be confirmed against the local Pentacam source pages before the JSON is exported.


## Version 2.1 laterality resilience

- Reads Right/Left from multiple small regions on both KC-Staging and Belin/Ambrósio.
- Uses fuzzy matching for minor OCR errors such as `Riqht`.
- If laterality still cannot be read, the required pages and extracted values are retained.
- The user receives a simple OD/OS selector with the source pages visible; the tool no longer fails or discards the study.
