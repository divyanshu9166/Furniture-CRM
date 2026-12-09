# Playwright's image ships Chromium and its system libraries. The tag must
# match the "playwright" version pinned in package.json.
FROM mcr.microsoft.com/playwright:v1.65.2-noble

WORKDIR /app
ENV NODE_ENV=production \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY *.js ./

# pwuser is the image's unprivileged user.
USER pwuser

CMD ["node", "index.js"]
