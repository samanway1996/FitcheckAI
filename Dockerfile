FROM node:22-slim AS web
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY apps/web apps/web
RUN npm run build

FROM python:3.12-slim
WORKDIR /app
COPY services/api/requirements.txt requirements.txt
RUN pip install --no-cache-dir -r requirements.txt
COPY services/api/fitcheck services/api/fitcheck
COPY data/catalog data/catalog
COPY --from=web /app/apps/web/dist apps/web/dist
ENV FITCHECK_DB=/tmp/fitcheck.sqlite3
EXPOSE 8080
CMD ["sh", "-c", "python3 -m uvicorn --app-dir services/api fitcheck.main:app --host 0.0.0.0 --port ${PORT:-8080}"]
