# FitCheck AI

FitCheck guides shoppers through placement, delivery access, and installation in one conversation. The React frontend handles chat, microphone, optional camera, and SKU cards. FastAPI owns measurements, revisions, SKU decisions, review requests, and unit economics.

## Run locally

Use Node.js 22+ and Python 3.11+.

```sh
python3 -m venv .venv
.venv/bin/python3 -m pip install -r services/api/requirements.txt
npm ci
npm run build
npm run serve
```

Open [FitCheck](http://localhost:8000) and choose **Start chat**. For UI development, run `npm run dev` separately and open [Vite on port 5173](http://localhost:5173). Vite forwards API requests to port 8000.

If your shell's Node fails to load an ICU library, run `./scripts/fitcheck serve` from the repo. The launcher uses Codex's bundled Node when the shell's Node cannot start. Run `./scripts/fitcheck check-live` in a second terminal to verify Gemini.

## Walkthrough

Say these lines in a Live session, or type them in text chat. On supported browsers, typed replies are read aloud by the browser and can be muted with **Read typed replies aloud**:

1. “A fridge under ₹50,000.”
2. Confirm placement width, depth, and height one at a time. Try 90 cm wide, 85 cm deep, and 195 cm high. FitCheck shows model cards after the third confirmation.
3. Say “Yes” when FitCheck offers to check the delivery route. You can say “No” to leave the route pending.
4. “The doorway is 75 to 80 centimetres.” Confirm the readback. Arctic 420's doorway check is pending and Arctic 330 clears the width. Correct the range to 76–77 cm to see Arctic 420's doorway check fail.
5. Say “Tell me about the 330” to expand its details, or “Request staff review” to save a review request.

The catalog includes manufacturer-sourced refrigerators, washing machines, dishwashers, and microwave ovens, alongside four synthetic rehearsal models. Try “a bottom-freezer fridge,” “a slimline dishwasher,” “a front-load washer,” or “a convection microwave.” Each category keeps its own confirmed measurements.

FitCheck adds 2 cm to each freestanding appliance dimension when checking placement. Built-in models use the cabinet opening dimensions. The cards also show delivery and hookup requirements where available. Packaged dimensions link to a manufacturer or retailer source where available. Estimates add a category-specific packaging allowance to the product dimensions and round up to the next centimetre. Entrance and lift comparisons based on those estimates stay pending until the boxed dimensions are verified. Once you confirm the exact placement width, depth, and height, a rotatable 3D preview shows the appliance or built-in installation envelope inside the measured space. A range stays available for rule-based checks until you confirm an exact number.

[Retailer view](http://localhost:8000/#retailer) shows a scenario with ₹15 screening cost/order, ₹9 estimated net/order, and a 0.94 percentage point break-even reduction. Change the assumptions to explore the sensitivity.

## Live setup

Copy `.env.example` to `.env`, then enter your Gemini Developer API key in `.env`. The file is ignored by Git. Restart with `npm run serve`. Look for **FitCheck: Gemini key loaded**, then run `npm run check:live` in a second terminal. The check opens a short-lived connection and reports whether Gemini accepts the setup. The default model is `gemini-3.8-live`. Set `FITCHECK_LIVE_MODEL=gemini-4-live` and restart the API to compare models. The browser authenticates with a single-use token and streams directly to Gemini. Use localhost or HTTPS.

**Start chat** asks for the Live access code when required. The API validates it before the browser requests the microphone and again before issuing a Gemini token. The camera is off until the shopper turns it on. The app accepts a clear spoken yes only for an active measurement it has read back. A qualified response or corrected number needs a fresh confirmation. The structured assessment survives reconnects. FitCheck does not store audio, camera frames, or transcripts server-side.

Set `FITCHECK_LIVE_ACCESS_CODE` in the API environment. Cloud Run and any service marked `FITCHECK_ENV=production` require it for Live token issuance. Use [the live rehearsal script](docs/demo-script.md) to verify the full flow on the demo device.

The retailer view estimates Gemini cost for the latest local assessment from recognized completed-turn modality breakdowns. The number excludes unpriced turns and should be reconciled against billing. Set `FITCHECK_INR_PER_USD` to display an INR estimate. The current rate card covers Gemini 3.8 Live and Gemini 4 Live.

## Validate

```sh
npm test
PYTHONPATH=services/api .venv/bin/python3 -m unittest discover -s services/api/tests -v
npm run build
```

The Docker build serves the frontend and API together. See [Cloud Run deployment](docs/cloud-run.md) for the hosted demo. Local SQLite persists on the same filesystem. Cloud Run's container filesystem is ephemeral, so use a durable store before retaining pilot orders.
