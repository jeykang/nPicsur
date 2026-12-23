# syntax=docker/dockerfile:1

# Build with:   docker build -t picsur .
# The image runs Picsur on port 8080, see the README for configuration.

# Every stage starts from the same Node image. It is written out in the three
# FROM lines that name it, because Dependabot does not read build arguments,
# and pinned to a digest so that a build starts from the image CI tested.
# Dependabot proposes newer ones and changes all three lines at once, see
# Dependencies in CONTRIBUTING.md.

# libvips is built from source, so that only the formats Picsur supports are
# enabled. Loaders for things like PDF, SVG or ImageMagick are left out
# entirely.
ARG VIPS_VERSION=8.18.8
ARG VIPS_SHA256=7871fc98498d90879d866b7de46cb52209dc859de7662dd6f596e7b0ff95014b

# So is zlib-ng, which takes the place of zlib. PNG screenshots take up to twice
# as long to convert with zlib, and Alpine only has zlib-ng as a library of its
# own, that nothing else uses.
ARG ZLIB_NG_VERSION=2.3.3
ARG ZLIB_NG_SHA256=f9c65aa9c852eb8255b636fd9f07ce1c406f061ec19a2e7d508b318ca0c907d1

# ------------------------------------------------------------------------------
FROM node:24.24.0-alpine3.24@sha256:0a86784c21bbebb1d901d01fcfb06659da580c0d7e81a712d93e4fa2fb3a89f0 AS vips
ARG VIPS_VERSION
ARG VIPS_SHA256
ARG ZLIB_NG_VERSION
ARG ZLIB_NG_SHA256

RUN apk add --no-cache \
      build-base cmake meson pkgconf \
      glib-dev expat-dev \
      libjpeg-turbo-dev libpng-dev libspng-dev libwebp-dev tiff-dev \
      libheif-dev libjxl-dev openjpeg-dev cgif-dev \
      libexif-dev lcms2-dev libimagequant-dev highway-dev

WORKDIR /build
# Libraries in /usr/local/lib are used before those of Alpine
RUN wget -q "https://github.com/zlib-ng/zlib-ng/archive/${ZLIB_NG_VERSION}/zlib-ng-${ZLIB_NG_VERSION}.tar.gz" \
 && echo "${ZLIB_NG_SHA256}  zlib-ng-${ZLIB_NG_VERSION}.tar.gz" | sha256sum -c - \
 && tar -xf "zlib-ng-${ZLIB_NG_VERSION}.tar.gz" \
 && cd "zlib-ng-${ZLIB_NG_VERSION}" \
 && cmake -B build -DCMAKE_BUILD_TYPE=Release \
      -DCMAKE_INSTALL_PREFIX=/usr/local -DCMAKE_INSTALL_LIBDIR=lib \
      -DZLIB_COMPAT=ON -DBUILD_SHARED_LIBS=ON -DBUILD_TESTING=OFF \
 && cmake --build build --parallel \
 && cmake --install build

RUN wget -q "https://github.com/libvips/libvips/releases/download/v${VIPS_VERSION}/vips-${VIPS_VERSION}.tar.xz" \
 && echo "${VIPS_SHA256}  vips-${VIPS_VERSION}.tar.xz" | sha256sum -c - \
 && tar -xf "vips-${VIPS_VERSION}.tar.xz" \
 && cd "vips-${VIPS_VERSION}" \
 && meson setup build --prefix=/usr/local --libdir=lib --buildtype=release \
      -Ddeprecated=false -Dexamples=false -Dcplusplus=false \
      -Dmodules=disabled -Dintrospection=disabled \
      -Djpeg=enabled -Dpng=enabled -Dspng=enabled -Dwebp=enabled \
      -Dtiff=enabled -Dheif=enabled -Djpeg-xl=enabled -Dopenjpeg=enabled \
      -Dcgif=enabled -Dnsgif=true -Dexif=enabled -Dlcms=enabled \
      -Dimagequant=enabled -Dhighway=enabled -Dzlib=enabled \
      -Dmagick=disabled -Dpoppler=disabled -Dpdfium=disabled -Drsvg=disabled \
      -Dcfitsio=disabled -Dopenexr=disabled -Dopenslide=disabled \
      -Dmatio=disabled -Dnifti=disabled -Draw=disabled -Duhdr=disabled \
      -Darchive=disabled -Dfftw=disabled -Dorc=disabled -Dquantizr=disabled \
      -Dpangocairo=disabled -Dfontconfig=disabled \
      -Dppm=false -Danalyze=false -Dradiance=false \
 && meson compile -C build \
 && meson install -C build \
 && rm -rf /build

# ------------------------------------------------------------------------------
# The image worker, linked to the libvips from above
FROM vips AS worker

RUN apk add --no-cache cargo
WORKDIR /picsur/worker

COPY worker ./
RUN cargo build --release --locked

# ------------------------------------------------------------------------------
# The JavaScript does not depend on the platform, and neither does anything it
# needs. So it is built once on the build machine, instead of under emulation
# for every platform.
FROM --platform=$BUILDPLATFORM node:24.24.0-alpine3.24@sha256:0a86784c21bbebb1d901d01fcfb06659da580c0d7e81a712d93e4fa2fb3a89f0 AS packages

RUN corepack enable
WORKDIR /picsur

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY shared/package.json shared/
COPY frontend/package.json frontend/
COPY backend/package.json backend/

# ------------------------------------------------------------------------------
# Production dependencies
FROM packages AS deps

RUN pnpm install --frozen-lockfile --prod --ignore-scripts

# ------------------------------------------------------------------------------
FROM packages AS build

RUN pnpm install --frozen-lockfile --ignore-scripts

COPY tsconfig.base.json ./
COPY branding branding
COPY shared shared
COPY frontend frontend
COPY backend backend
RUN pnpm --filter picsur-shared build \
 && pnpm --filter picsur-frontend build \
 && pnpm --filter picsur-backend build

# ------------------------------------------------------------------------------
FROM node:24.24.0-alpine3.24@sha256:0a86784c21bbebb1d901d01fcfb06659da580c0d7e81a712d93e4fa2fb3a89f0

COPY --from=vips /usr/local/lib/ /usr/local/lib/
COPY --from=worker /picsur/worker/target/release/picsur-worker /picsur/worker/target/release/
COPY --from=deps --chown=root:root /picsur /picsur
COPY --from=build /picsur/shared/dist /picsur/shared/dist
COPY --from=build /picsur/backend/dist /picsur/backend/dist
COPY --from=build /picsur/frontend/dist /picsur/frontend/dist
COPY branding /picsur/branding

# Install exactly the shared libraries that libvips and the image worker link
# against, plus tini to forward signals and reap the worker processes.
# Alpine splits libheif's codecs into plugins and only installs the decoders
# by default, the AV1 encoder is needed to write AVIF and HEIF.
RUN apk add --no-cache --virtual .scan pax-utils \
 && runDeps="$(scanelf --needed --nobanner --format '%n#p' --recursive /usr/local/lib /picsur/worker \
      | tr ',' '\n' | sort -u \
      | awk 'system("[ -e /usr/local/lib/" $1 " ]") == 0 { next } { print "so:" $1 }')" \
 && apk add --no-cache $runDeps libheif-aom tini \
 && apk del .scan

# Fail the build, rather than publish an image that can not handle one of the
# formats Picsur supports
RUN --mount=type=bind,source=backend/test/e2e/fixtures/hevc.heic,target=/tmp/hevc.heic \
    node --input-type=module <<'EOF'
import { readFile } from 'node:fs/promises';
import { ImageWorkerPool } from '/picsur/backend/dist/workers/image-worker.pool.js';

const pool = new ImageWorkerPool();
async function convert(image, from, to) {
  const limits = { time: 60_000, memory: 1024 };
  const result = await pool.convert(image, { from, to, options: {} }, limits);
  if (!Buffer.isBuffer(result)) {
    throw new Error(`${from} to ${to}: ${result.getDebugMessage()}`);
  }
  return result;
}

// Photos from phones are HEIC, which libheif reads with the libde265 plugin
const photo = await readFile('/tmp/hevc.heic');
const png = await convert(photo, 'image:heif', 'image:png');
for (const format of ['jpeg', 'png', 'webp', 'tiff', 'gif', 'avif', 'heif', 'jxl', 'jp2']) {
  const type = format === 'gif' ? 'anim:gif' : `image:${format}`;
  const image = await convert(png, 'image:png', type);
  const pixels = await convert(image, type, 'image:qoi');
  if (pixels.readUInt32BE(4) !== 64) throw new Error(`Could not read back ${format}`);
}
console.log('The image worker handles every format');
EOF

ENV NODE_ENV=production \
    PICSUR_PRODUCTION=true \
    PICSUR_HOST=0.0.0.0 \
    PICSUR_PORT=8080

# Where images are stored on disk, when they are. A volume mounted here for
# the first time gets this owner, so Picsur can write to it.
RUN mkdir /picsur/images && chown node:node /picsur/images

WORKDIR /picsur
USER node
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PICSUR_PORT:-8080}/api/info" || exit 1

# Memory settings for V8, measured with Picsur:
# - The heap for short-lived objects is half its usual size, so Picsur takes
#   about 250 MB instead of 390 MB while it is busy. It handles a few percent
#   fewer requests at most.
# - V8 keeps the memory it took while Picsur was busy, and only gives it back
#   after a garbage collection meant to, which it does not run by itself.
#   With --expose-gc Picsur runs one when it is idle, and takes 120 MB instead
#   of 160 MB then, going back to about 140 MB after being busy.
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "--max-semi-space-size=16", "--expose-gc", "backend/dist/main.js"]
