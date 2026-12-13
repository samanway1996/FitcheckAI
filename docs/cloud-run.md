# FitCheck demo on Cloud Run

The Dockerfile builds the frontend and API into one service. The demo is deployed at [FitCheck on Cloud Run](https://fitcheck-1025959035321.asia-south1.run.app) using project `fitcheckai-517517`, service `fitcheck`, region `asia-south1` (Mumbai).

## Deploy

1. Sign in with `gcloud auth login` using the account with access to the FitCheck project. Verify the project with `gcloud projects describe fitcheckai-517517`. Source deployment uses Cloud Run, Cloud Build, and Artifact Registry.
2. Store the Gemini key and a separate demo access code in Secret Manager. Use secret names `fitcheck-gemini-api-key` and `fitcheck-demo-access-code`. Grant the Cloud Run runtime service account Secret Accessor on those two secrets. Keep the local `.env` on the development machine.
3. From the repo root, inspect the source upload with `gcloud meta list-files-for-upload`. The list should contain the Docker build inputs. The repo's `.gcloudignore` excludes local credentials, databases, and build output.
4. Deploy the shared demo with a single instance and scale-to-zero:

```sh
gcloud run deploy fitcheck \
  --project=fitcheckai-517517 \
  --region=asia-south1 \
  --source=. \
  --service-account=fitcheck-runtime@fitcheckai-517517.iam.gserviceaccount.com \
  --set-secrets=GEMINI_API_KEY=fitcheck-gemini-api-key:1,FITCHECK_LIVE_ACCESS_CODE=fitcheck-demo-access-code:1 \
  --min-instances=0 \
  --max-instances=1 \
  --no-invoker-iam-check
```

The public HTTPS link opens without a Google Cloud IAM grant. The app uses the demo access code for Live token issuance. When sharing, send the access code separately from the link to limit use of the Gemini key. Demo SQLite state can be lost on instance replacement.

## Verify

- Load the service URL over HTTPS. Check `/api/health` for `liveConfigured: true`.
- Open **Start chat**, enter the demo access code when prompted, and verify voice, optional camera, and the 75–80 cm → 76–77 cm correction.
- End the call and export the rehearsal timings. Check Cloud Run logs for errors.
- For a subsequent deployment, restore traffic to the previous working revision if the new revision fails the checks. To stop public access, run `gcloud run services update fitcheck --project=fitcheckai-517517 --region=asia-south1 --invoker-iam-check`.

[Cloud Run source deployment](https://docs.cloud.google.com/run/docs/deploying-source-code) · [Configure Cloud Run secrets](https://docs.cloud.google.com/run/docs/configuring/services/secrets)
