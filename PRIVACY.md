# Privacy and Data Flow — Version 2.0

## Local processing

1. GitHub Pages serves static HTML, CSS, and JavaScript.
2. The user selects a Continuum ZIP from the Northwestern-managed laptop.
3. JSZip opens the archive in browser memory.
4. Only the Topometric/KC-Staging and Belin/Ambrósio report pages are processed by Tesseract.js Web Workers in the browser.
5. The user verifies and edits the extracted model inputs.
6. The browser generates a deidentified JSON object.

## The application does not contain

- A patient-file form submission endpoint
- A database
- Analytics scripts
- A fetch/XHR call that transmits the selected ZIP or report images

The page does download its pinned JavaScript OCR libraries and English OCR model from the locations specified in `index.html`.

## JSON content

The JSON contains only:

- Random deidentified case code
- Age
- OD/OS A, B, C, Kmax, BAD-D, and ARTmax
- Scan interval in days for longitudinal cases

The JSON excludes names, MRNs, DOBs, exact dates/times, original filenames, and images.

## Governance

The workflow remains a research prototype and should be reviewed under the applicable Northwestern IRB, data-security, privacy, and information-security requirements before routine identifiable-data use.
