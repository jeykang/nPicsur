<img align="left" width="100" height="100" style="border-radius: 15%" src="branding/logo/picsur.svg" alt=""/>

# nPicsur

nPicsur is a self-hosted image sharing service. It’s a maintained fork of [Picsur](https://github.com/CaramelFur/Picsur), created by Caramel. The app still uses the name **Picsur** and the `PICSUR_` prefix for environment variables.

## What changed in this fork

- Store images in Postgres, [on disk](#storing-images-on-disk), or [in S3](#storing-images-in-s3). Move existing files between them from Settings → Server.
- Serve Picsur [under a path](#serving-picsur-under-a-path) such as `/picsur` behind a reverse proxy.
- Manage accounts, roles, and server settings in the browser. Use passwords, [OpenID Connect](#logging-in-with-openid-connect), or both.
- New installations generate a random admin password unless you supply one. Changing your password under Settings → Account signs you out of other sessions.
- Picsur limits request and conversion rates. It stores hashes of API keys and [restricts what keys can do](#api). Deletion links ask for confirmation so chat previews can open them safely.
- Instances no longer send usage statistics to the original author. Administrators can opt in to visit tracking with Ackee.
- The server uses Node.js 24, NestJS 12, and Fastify 5. A separate Rust worker converts images with libvips. The frontend uses Angular 22.
- CI tests all three storage options and runs API and browser tests against the amd64 and arm64 Docker images before publication.

## Features

- Select, drop, or paste one or more images. Guest uploads are disabled by default. [Administrators can enable them](#how-do-i-allow-users-to-register-their-own-accounts).
- Share short links, copy embed code, or group images into albums. Choose which images appear in the gallery.
- Search **My images** by name and filter by stored format, album, or upload date. Select several images to manage their albums or delete them together.
- Resize, rotate, flip, remove transparency, invert colors, or convert to grayscale by editing the image URL.
- [Save the original file](#how-do-i-keep-original-files) alongside the processed image, set an expiry time, or delete an upload with a secret link.
- Upload from ShareX or the [API](#api) with an API key.
- Choose a light or dark theme or follow your system setting.

The Docker image supports JPEG, PNG, APNG, WebP, GIF, TIFF, AVIF, HEIF/HEIC, BMP, ICO, TGA, QOI, JPEG XL, and JPEG 2000. PNG, WebP, and GIF support animation. When running from source, HEIC, JPEG XL, and JPEG 2000 require a libvips build with the corresponding codecs.

## Running your own instance

Save the following as `docker-compose.yml`. It runs Picsur and Postgres and stores images in the database. The [annotated Compose file](support/picsur.docker-compose.yml) includes more configuration examples.

```yaml
services:
  picsur:
    image: ghcr.io/jeykang/npicsur:latest
    container_name: picsur
    ports:
      - '8080:8080'
    environment:
      PICSUR_DB_HOST: picsur_postgres
      # PICSUR_ADMIN_PASSWORD: CHANGE_ME
    restart: unless-stopped
    depends_on:
      - picsur_postgres
  picsur_postgres:
    image: postgres:17-alpine
    container_name: picsur_postgres
    environment:
      POSTGRES_DB: picsur
      POSTGRES_PASSWORD: picsur
      POSTGRES_USER: picsur
    restart: unless-stopped
    volumes:
      - picsur-data:/var/lib/postgresql/data
volumes:
  picsur-data:
```

Run `docker compose up -d`. Unless you set `PICSUR_ADMIN_PASSWORD`, Picsur generates a password when it creates the `admin` account. Find it in the first startup log.

```sh
docker logs picsur 2>&1 | grep -i password
```

Open <http://localhost:8080>, log in as `admin`, and change the password under Settings → Account. Changing `PICSUR_ADMIN_PASSWORD` later has no effect on an existing account.

Use a reverse proxy with HTTPS for remote access. Clipboard buttons need HTTPS or localhost.

The `latest` tag tracks stable releases. The `edge` tag tracks `master`, including [unreleased changes](CHANGELOG.md).

### Configuration

Set the following options in the server environment. With Docker Compose, edit the `picsur` service’s `environment` section and run `docker compose up -d` to apply changes. A container restart alone keeps the old environment.

| Variable                      | Default                             | Description                                                                                                                         |
| ----------------------------- | ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `PICSUR_DB_HOST`              | `localhost`                         | Postgres host. Use the database service name in Compose                                                                             |
| `PICSUR_DB_PORT`              | `5432`                              | Postgres port                                                                                                                       |
| `PICSUR_DB_USERNAME`          | `picsur`                            | Postgres user                                                                                                                       |
| `PICSUR_DB_PASSWORD`          | `picsur`                            | Password for the Postgres user                                                                                                      |
| `PICSUR_DB_DATABASE`          | `picsur`                            | Database name                                                                                                                       |
| `PICSUR_ADMIN_PASSWORD`       | random, logged once                 | Initial password for `admin`. Only the first 72 UTF-8 bytes count                                                                   |
| `PICSUR_JWT_SECRET`           | generated and stored in Postgres    | Signs login tokens. Anyone with this secret can impersonate any user                                                                |
| `PICSUR_ENCRYPTION_KEY`       | generated and stored in Postgres    | Encrypts secrets saved in Settings → Server. Set this to keep the key outside the database                                          |
| `PICSUR_HOST` / `PICSUR_PORT` | `0.0.0.0` / `8080`                  | Address and port the server listens on                                                                                              |
| `PICSUR_BASE_PATH`            | `/`                                 | [Path prefix](#serving-picsur-under-a-path) for a reverse proxy, such as `/picsur`                                                  |
| `PICSUR_STATIC_FRONTEND_ROOT` | bundled frontend                    | Directory containing a custom frontend                                                                                              |
| `PICSUR_PRODUCTION`           | `true` in Docker, otherwise `false` | Use `true` in production. Development mode synchronizes the database schema with the code and enables verbose logging               |
| `PICSUR_DEMO`                 | `false`                             | **Deletes all images at each interval.** Also grants uploads to guests. Revoke that permission manually when you turn off demo mode |
| `PICSUR_DEMO_INTERVAL`        | `300000`                            | Milliseconds between demo cleanups (five minutes by default)                                                                        |

You can also configure the following options under Settings → Server. Saved values take precedence over environment variables. The page lists overridden variables and lets you restore their values.

| Variable                            | Default                            | Description                                                                                                                                                                                |
| ----------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PICSUR_STORAGE_DRIVER`             | `database`                         | Destination for new uploads. Choose `database`, `s3`, or `filesystem`                                                                                                                      |
| `PICSUR_STORAGE_PATH`               | unset                              | [Directory for files on disk](#storing-images-on-disk)                                                                                                                                     |
| `PICSUR_S3_*`                       |                                    | [S3 storage settings](#storing-images-in-s3)                                                                                                                                               |
| `PICSUR_MAX_FILE_SIZE`              | `128000000`                        | Maximum size of each file in bytes. The settings page shows MB (128 by default)                                                                                                            |
| `PICSUR_GUEST_UPLOAD_EXPIRY`        | `0`                                | Maximum lifetime of guest uploads, such as `1d`. Set to `0` for no limit                                                                                                                   |
| `PICSUR_MAX_CONCURRENT_CONVERSIONS` | available CPU parallelism          | Maximum simultaneous conversions. Up to 100 more requests can wait for a worker                                                                                                            |
| `PICSUR_CONVERSION_RATE_LIMIT`      | `120`                              | New conversions per client IP per minute. Set to `0` to disable this limit                                                                                                                 |
| `PICSUR_CONVERSION_TIME_LIMIT`      | `15s`                              | Time limit per conversion, from `1s` to `10m`                                                                                                                                              |
| `PICSUR_CONVERSION_MEMORY_LIMIT`    | `512`                              | Additional memory per conversion in MB. Requires Linux with readable `/proc/self/status`                                                                                                   |
| `PICSUR_ALLOW_EDITING`              | `true`                             | Allow resizing, rotation, and other URL edits. Format conversion remains available when disabled                                                                                           |
| `PICSUR_REMOVE_DERIVATIVES_AFTER`   | `7d`                               | Remove unused converted versions after this period and recreate them on demand. Set to `0` to disable cleanup by age                                                                       |
| `PICSUR_TRUST_PROXY`                | IPv4 loopback and private networks | Proxies trusted to supply client addresses for rate limits. Use `true`, `false`, or a comma-separated list of IP addresses, CIDR ranges, or names (`loopback`, `linklocal`, `uniquelocal`) |
| `PICSUR_HOST_OVERRIDE`              | unset                              | Public URL for shared links and provider login. Include the base path, for example `https://example.com/picsur`                                                                            |
| `PICSUR_OIDC_*`                     |                                    | [OpenID Connect settings](#logging-in-with-openid-connect)                                                                                                                                 |
| `PICSUR_PASSWORD_LOGIN`             | `true`                             | Allow password login and, if permitted, password registration                                                                                                                              |
| `PICSUR_JWT_EXPIRY`                 | `7d`                               | Lifetime of each login token, from `1m` to `365d`                                                                                                                                          |
| `PICSUR_BCRYPT_STRENGTH`            | `10`                               | Password hashing cost, from 4 to 15. Each step roughly doubles the work                                                                                                                    |
| `PICSUR_TRACKING_URL`               | unset                              | [Ackee](https://github.com/electerious/Ackee) server URL. Picsur proxies visit reports                                                                                                     |
| `PICSUR_TRACKING_ID`                | unset                              | Ackee website ID. Tracking requires both the URL and ID                                                                                                                                    |
| `PICSUR_VERBOSE`                    | `false`                            | Enable verbose logging in production. Logs may include sensitive data                                                                                                                      |

For duration settings, include a unit, such as `15s`, `30m`, `12h`, or `7d`. A number without a unit is in milliseconds. Boolean environment variables accept `true`, `false`, `yes`, `no`, `1`, or `0`. Use `true` or `false` for the special values of `PICSUR_TRUST_PROXY`.

When running directly from source, you can put variables in a `.env` file in the server’s working directory. Process environment variables take precedence.

Of the server’s environment variables, the Rust worker inherits only `VIPS_*` settings, such as `VIPS_CONCURRENCY`. Picsur passes the memory limit separately. `SHARP_*` settings have no effect on conversions.

### Applying and resetting settings

Changes saved in Settings → Server take effect immediately for conversion time and memory limits, URL editing, converted file cleanup, guest upload expiry, the public address, login token lifetime, password hashing cost, and Ackee tracking. Other changes require a restart.

If a restart from the settings page fails, Picsur tries to restore the previous startup settings. Changes that already took effect stay in place.

Use the CLI to check where each setting comes from. Resetting a setting removes its saved value so the environment variable or default applies after a restart.

```sh
docker exec picsur node backend/dist/cli.js settings list
docker exec picsur node backend/dist/cli.js settings reset max_file_size
docker restart picsur
```

### Protecting saved secrets

Picsur encrypts the S3 secret access key and OpenID Connect client secret saved on the settings page. By default, the encryption key is in the same database, so anyone with a database copy can decrypt those secrets.

To keep the key separate, set `PICSUR_ENCRYPTION_KEY` to a random value generated with `openssl rand -base64 32`. On the next start, Picsur re-encrypts secrets protected by the database key and removes that key. Back up the new key separately. If you lose it, you’ll need to enter the secrets again.

Encrypted values use the format `enc:v1:env:...` or `enc:v1:db:...`. See [`settings-encryption.ts`](backend/src/config/settings-encryption.ts) for the format and manual decryption details.

## Serving Picsur under a path

To serve Picsur at `https://example.com/picsur/`, set `PICSUR_BASE_PATH` to `/picsur`. Use the same prefix for links to the web app and the API.

```yaml
services:
  picsur:
    # ...
    environment:
      PICSUR_BASE_PATH: /picsur
```

Use a path such as `/apps/picsur`. Leading and trailing slashes are optional. Each segment may contain ASCII letters, digits, and `-`, `.`, `_`, or `~`. Empty segments, `.`, and `..` are invalid. The first segment cannot be `api`, `i`, `assets`, or `media`.

The reverse proxy can forward the full path or strip the prefix. This Nginx example strips `/picsur/` and forwards the request to Picsur at the root.

```nginx
location /picsur/ {
    client_max_body_size 128m;
    proxy_pass http://127.0.0.1:8080/;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
}
```

The trailing slash on `proxy_pass` strips the prefix. Omit that slash to forward the full path. Nginx redirects `/picsur` to `/picsur/`. Forwarding `$http_host` preserves a nonstandard port in generated links.

By default, the web app builds sharing links from the address in your browser. The upload API uses the request protocol and host plus the base path. ShareX exports always use the browser address.

If you set **Public address** (`PICSUR_HOST_OVERRIDE`), include the path, as in `https://example.com/picsur`. Picsur uses the full public address for image and album links. For OpenID Connect it combines the public origin with `PICSUR_BASE_PATH` and `/user/oidc`. Register the exact URI shown under Settings → Server, in this case `https://example.com/picsur/user/oidc`.

Use the same base path for other URLs in this guide. For example, the API reference is at `https://example.com/picsur/api/openapi.json`.

Picsur keeps browser logins and cached server settings separate for each installation path. If you upgrade from a version that shared these across paths, log in once at each installation. Apps on the same origin (scheme, host, and port) can still read each other’s browser storage. Only share an origin with apps you trust with your login token.

## Storing images on disk

Store image files in a directory while keeping metadata in Postgres. Back up both the directory and the database.

Add a volume for `/picsur/images` to your Compose file.

```yaml
services:
  picsur:
    # ...
    volumes:
      - picsur-images:/picsur/images
volumes:
  picsur-data:
  picsur-images:
```

For a host directory, use a bind mount such as `./images:/picsur/images`. The Docker image runs as UID 1000 and needs write access. For a new directory, run `mkdir images` followed by `sudo chown 1000:1000 images`.

Apply the volume change with `docker compose up -d`. Under Settings → Server → Image storage, select **Directory on disk**, enter `/picsur/images`, and choose **Test directory**. The test creates the directory if necessary and checks that Picsur can write and read a file. If Picsur warns that the directory is outside a volume, check the mount before saving. Replacing the container could otherwise delete the files.

Save and restart, then [move existing images](#moving-existing-images) if needed. To configure storage through the environment, set both variables below.

| Variable                | Value                                                        |
| ----------------------- | ------------------------------------------------------------ |
| `PICSUR_STORAGE_DRIVER` | `filesystem`                                                 |
| `PICSUR_STORAGE_PATH`   | Absolute path inside the container, such as `/picsur/images` |

Within that directory, Picsur stores files under `images/<image-id>/`. Each image has a `master` file, an optional `original`, and a `derivatives/` directory for cached conversions. Picsur writes files under temporary names and renames them once the write succeeds.

To move a Docker volume’s contents to another host directory, stop Picsur, copy the files, and mount the new location at the same container path. Keep the old files until you verify the new mount. A saved directory setting overrides `PICSUR_STORAGE_PATH`.

## Storing images in S3

Picsur supports Amazon S3 and S3-compatible services such as Garage, MinIO, and RustFS. Back up both the bucket and the Postgres database, which holds the image metadata.

1. Under Settings → Server → Image storage, select **S3-compatible object storage** and enter the bucket details. Enable **Path-style addressing** if your service expects URLs like `https://host/bucket`.
2. Choose **Test bucket**. Picsur tries to create a missing bucket, then writes and deletes a test object.
3. Save and restart. You can now [move existing images](#moving-existing-images) to the bucket.

You can also configure S3 through environment variables. To keep the encryption key for a saved secret outside the database, see [Protecting saved secrets](#protecting-saved-secrets).

| Variable                      | Description                                                                        |
| ----------------------------- | ---------------------------------------------------------------------------------- |
| `PICSUR_STORAGE_DRIVER`       | Set to `s3` to store new images in the bucket                                      |
| `PICSUR_S3_BUCKET`            | Bucket name. Picsur tries to create the bucket if it’s missing                     |
| `PICSUR_S3_REGION`            | Defaults to `us-east-1`                                                            |
| `PICSUR_S3_ENDPOINT`          | Custom endpoint, such as `https://s3.example.com`. Omit for Amazon S3              |
| `PICSUR_S3_FORCE_PATH_STYLE`  | Set to `true` for path-style URLs. Defaults to `false`                             |
| `PICSUR_S3_ACCESS_KEY_ID`     | Access key ID. Omit both credentials to use the AWS SDK’s default credential chain |
| `PICSUR_S3_SECRET_ACCESS_KEY` | Secret access key paired with the access key ID                                    |
| `PICSUR_S3_PREFIX`            | Optional prefix for Picsur objects, such as `picsur/`                              |

## Moving existing images

Changing the storage destination affects new uploads after restart. Existing files stay where they are until you move them. Keep the old storage configured so Picsur can read them.

In Settings → Server, choose **Restart and move** when prompted, or restart first and choose **Move to the database**, **Move to the directory**, or **Move to the bucket** under **Image storage**. Picsur continues serving requests during the move. Only one move can run at a time across the web app and CLI. Stopping a move leaves files already transferred at their destination. Start it again to move the rest.

Picsur moves the processed images and any saved originals. It discards cached conversions outside the destination and recreates them on demand. The settings page blocks changes to the directory path, bucket name, endpoint, or prefix while Picsur still has image files at that location. Unrelated files can stay there.

To use the CLI, first apply the new storage settings and restart Picsur. The CLI reads the saved settings even if the running server still uses the previous ones.

```sh
# Check file counts by location.
docker exec picsur node backend/dist/cli.js storage status

# Move existing files to the configured destination. Rerun to resume.
docker exec picsur node backend/dist/cli.js storage migrate

# Preview unused files in all configured buckets and directories.
docker exec picsur node backend/dist/cli.js storage gc --dry-run

# Delete those files. By default, files less than an hour old are skipped
# to protect uploads in progress. Use --min-age <seconds> to change the cutoff.
docker exec picsur node backend/dist/cli.js storage gc
```

## Logging in with OpenID Connect

OpenID Connect lets users log in through Authelia, Authentik, Keycloak, Pocket ID, Google, or another compatible provider. You can keep password login enabled or turn it off. Picsur uses [openid-client](https://github.com/panva/openid-client).

### At the provider

Create a confidential client (web application) using the authorization code flow:

- **Redirect URI:** `https://picsur.example.com/user/oidc`. Use the exact URI shown in Settings → Server, without wildcards. It uses your configured public address, if set.
- **Scopes**: `openid profile email`.
- **PKCE:** `S256` (always enabled).
- **Client authentication:** `client_secret_basic`, falling back to `client_secret_post` if the provider does not support it.

For Authelia, a client in its configuration looks like this:

```yaml
identity_providers:
  oidc:
    clients:
      - client_id: 'picsur'
        client_name: 'Picsur'
        # The digest of the secret you give Picsur
        client_secret: '$pbkdf2-sha512$310000$...'
        public: false
        authorization_policy: 'two_factor'
        require_pkce: true
        pkce_challenge_method: 'S256'
        redirect_uris:
          - 'https://picsur.example.com/user/oidc'
        scopes:
          - 'openid'
          - 'profile'
          - 'email'
        response_types:
          - 'code'
        grant_types:
          - 'authorization_code'
        access_token_signed_response_alg: 'none'
        userinfo_signed_response_alg: 'none'
        token_endpoint_auth_method: 'client_secret_basic'
```

Generate the secret for Picsur and its digest for Authelia with `authelia crypto hash generate pbkdf2 --variant sha512 --random --random.length 72 --random.charset rfc3986`. See [Authelia’s documentation](https://www.authelia.com/integration/openid-connect/frequently-asked-questions/#client-secret).

### In Picsur

Under Settings → Server → Login, enter the issuer URL (for example, `https://auth.example.com`), client ID, client secret, and provider name. Test the connection, save, and restart. The login page will show a button for the provider.

Existing users link their provider account under Settings → Account. Each provider account can link to one Picsur account, and vice versa. Links use the provider’s account ID, never a matching username or email address.

Enable **Create accounts for new users** to let provider users register automatically with the default roles. Otherwise, users must link an existing Picsur account first.

Only enable automatic registration if the provider restricts access to the intended users. Authelia requires a client authorization policy: its usual access control rules [do not apply to OpenID Connect](https://www.authelia.com/integration/openid-connect/frequently-asked-questions/#why-doesnt-the-access-control-configuration-work-with-openid-connect-10). This policy restricts access to the `picsur` group:

```yaml
identity_providers:
  oidc:
    authorization_policies:
      picsur:
        default_policy: 'deny'
        rules:
          - policy: 'two_factor'
            subject: 'group:picsur'
    clients:
      - client_id: 'picsur'
        authorization_policy: 'picsur'
        # And the rest as above
```

New accounts use the `preferred_username` claim, or your configured claim. Picsur removes characters other than letters and digits, and adds a number if the name is taken. These accounts have no password initially; users can set one under Settings → Account.

After linking your own account, you can disable **Password login**. This also disables password registration. If the provider becomes unavailable, reset the setting and restart Picsur to restore password login. If you disabled it through `PICSUR_PASSWORD_LOGIN`, remove that variable too:

```sh
docker exec picsur node backend/dist/cli.js settings reset password_login
docker restart picsur
```

Enable **Redirect to provider automatically** to skip the Picsur login page. You can still open it at `/user/login?local`.

The same can be set with environment variables:

| Variable                     | Description                                                                 |
| ---------------------------- | --------------------------------------------------------------------------- |
| `PICSUR_OIDC_ISSUER`         | The issuer of the provider, or the address of its discovery document        |
| `PICSUR_OIDC_CLIENT_ID`      |                                                                             |
| `PICSUR_OIDC_CLIENT_SECRET`  |                                                                             |
| `PICSUR_OIDC_NAME`           | Provider name on the login button. Defaults to `single sign-on`             |
| `PICSUR_OIDC_SCOPE`          | Defaults to `openid profile email`                                          |
| `PICSUR_OIDC_USERNAME_CLAIM` | The claim new accounts are named after, defaults to `preferred_username`    |
| `PICSUR_OIDC_AUTO_REGISTER`  | `true` to create accounts for new users                                     |
| `PICSUR_OIDC_AUTO_LAUNCH`    | `true` to redirect to the provider automatically                            |
| `PICSUR_PASSWORD_LOGIN`      | `false` to turn off password login, which only works with a provider set up |

Account links are specific to a provider. While password login is disabled, Picsur prevents changing the provider or unlinking accounts to avoid locking users out.

## Upgrading from Picsur 0.5

1. Back up the database, for example with `docker exec picsur_postgres pg_dump -U picsur picsur > picsur.sql`.
2. Change the image to `ghcr.io/jeykang/npicsur:latest`, and start it. The database is upgraded automatically.
3. Accounts and passwords stay as they are. If the admin password is still the old default `picsur`, Picsur warns about it in the log: change it in the settings.

Changes to existing behavior:

- Deleting a user also deletes their images. To remove images left by users deleted in Picsur 0.5:

  ```sh
  docker exec picsur node backend/dist/cli.js images delete-orphaned --dry-run
  docker exec picsur node backend/dist/cli.js images delete-orphaned
  ```

- Deletion links open a page that asks for confirmation. Links saved by ShareX keep working.
- The public gallery starts empty. Users choose which images to include. The guest and user roles receive the “View the gallery” permission.
- The token from `/api/user/me` is empty when authenticated with an API key. API keys are used directly instead.
- API keys are shown only at creation. Existing keys and ShareX configs still work. Each new ShareX config gets its own key.
- API keys cannot create other keys or change accounts, roles, or server settings. See [API](#api).
- New passwords can be up to 72 bytes long. Longer existing passwords still work.
- The image metadata (`/i/meta/:id`) only shows the uploader's id and username.
- The statistics proxy (`/api/usage/report`) only accepts JSON.
- System settings move to Settings → Server automatically. Saved values override environment variables, including `PICSUR_JWT_EXPIRY`. See [Configuration](#configuration).
- Ackee tracking requires both a server URL and website ID. The separate enable switch has been removed.

## Upgrading Postgres

Postgres 14 [reaches end of support](https://www.postgresql.org/support/versioning/) on 12 November 2026. Major upgrades require migrating the database ([Postgres documentation](https://www.postgresql.org/docs/current/upgrading.html)). Images stored in S3 stay in the bucket, keeping the database migration small.

1. Stop Picsur and export the database:

   ```sh
   docker compose stop picsur
   docker exec picsur_postgres pg_dump -U picsur picsur > picsur.sql
   ```

2. Change the image to `postgres:17-alpine` and use a new volume, such as `picsur-data17:/var/lib/postgresql/data`. Declare it under `volumes:` too. Keep the same `POSTGRES_PASSWORD` and retain the old volume until you verify the upgrade.
3. Start the new Postgres, and wait until `docker logs picsur_postgres` says `PostgreSQL init process complete`.

   ```sh
   docker compose up -d picsur_postgres
   ```

4. Import the database, and start Picsur again:

   ```sh
   docker exec -i picsur_postgres psql -U picsur -d picsur < picsur.sql
   docker compose up -d
   ```

## FAQ

### How do I allow users to register their own accounts?

Registration is disabled by default to prevent unintended public uploads.

Under Settings → Roles, edit the guest role and grant **Register**. The login page will then show a registration button.

### How do I show images in the gallery, or close it?

Edit an image and enable **Show in the public gallery**. Anyone with the **View the gallery** permission can find it there, including guests by default. Other images are accessible through their links.

To restrict the gallery, remove **View the gallery** from the guest role under Settings → Roles. Remove it from the user role too to restrict access to admins and any custom roles that still have the permission.

### How do I make images expire by themselves?

Set **New images expire after** under Settings → Preferences. It applies to future uploads; you can change each image’s expiry later. Set a separate expiry when exporting a ShareX config, or use `/api/image/upload?expires_after=<seconds>` for API uploads. Use `0` for no expiry.

**Guest uploads expire after**, under Settings → Server, sets the maximum lifetime for anonymous uploads.

### How do I keep original files?

Picsur strips metadata from uploads and converts some formats. It does not keep a separate copy of the original file by default.

Enable **Keep original file** under Settings → Preferences to preserve future uploads exactly as submitted. The setting saves immediately.

Original files retain EXIF metadata, including location data. Check for sensitive information before sharing them.

### What is QOI?

[QOI](https://qoiformat.org/) is a lossless image format designed for fast encoding and decoding. Picsur stores uploads such as TIFF, HEIC, and TGA as QOI. JPEG, PNG, APNG, WebP, and GIF keep their original format, with metadata removed.

### I get "Copying to clipboard failed"

Clipboard access requires HTTPS or localhost. Configure HTTPS for your instance.

## Development

Install Node.js 24 (see `.nvmrc`), [Rust](https://rustup.rs) 1.88 or newer, and Docker, then enable pnpm through Corepack and prepare the project:

```sh
corepack enable
pnpm install
pnpm devdb:start

pnpm --filter picsur-shared build
pnpm build:worker
```

The image worker in `worker` runs on Linux and macOS; use WSL on Windows. Build it again after changing it. It uses libvips 8.18 or newer if `pkg-config` finds it. Otherwise it uses the version that comes with sharp, a development dependency, which does not support HEIC, JPEG XL, or JPEG 2000.

Run the frontend and backend watchers in separate terminals:

```sh
# Terminal 1: rebuild the frontend on changes
pnpm --filter picsur-frontend watch
```

```sh
# Terminal 2: serve the API and frontend on http://localhost:8080
pnpm --filter picsur-backend start:dev
```

Tests, with the development database running:

```sh
pnpm --filter picsur-backend build
pnpm --filter picsur-backend test:unit
pnpm --filter picsur-backend test:e2e
cargo test --manifest-path worker/Cargo.toml
```

End-to-end tests start the built backend against a temporary database, and can also run against object storage or a Docker image built with `docker build -t picsur .`; see [`server.ts`](backend/test/e2e/helpers/server.ts) for options.

Browser tests open the built frontend in Chromium and accept the same options:

```sh
pnpm --filter picsur-backend exec playwright install chromium

pnpm build
pnpm --filter picsur-backend test:browser
```

After a failure, run `pnpm --filter picsur-backend exec playwright show-report test/browser/.output/report` to see the error and a screenshot.

## API

Open `/api/openapi.json` in Swagger UI or Postman for the API reference. It is generated from the running server’s request and response schemas and lists the permissions each route requires. Anonymous requests use the guest role’s permissions.

Authenticate with either:

- `Authorization: Bearer <token>`, using a token from `/api/user/login`.
- `Authorization: Api-Key <key>`, using a key from Settings → API keys.

API keys have the permissions of their owner, except for what could turn a leaked key into lasting access. Use a login token to create API keys, create or change users, change roles or server settings, set your password, or link a login. The reference says which routes do not accept API keys.

Upload responses include the viewer URL in `data.links.view` and a direct image URL in `data.links.image`. Both use `data.short_id`, the 22-character, case-sensitive Base64URL encoding of the image UUID’s 16 bytes, without padding. The same image opens with either ID in `/view/<id>`, `/i/<id>.<format>`, and `/i/meta/<id>`. Omitting the extension requests the original file, if saved.

Use the UUID in `data.id` for API operations and deletion links. Existing links and ShareX configurations keep working. Export a new ShareX configuration for shorter links, or use `{json:data.short_id}` in the image and thumbnail URLs of a custom configuration.

Schema definitions are in `shared`. The original project’s [Postman reference](https://www.postman.com/caramel-team/workspace/picsur/collection/1841871-78e559b6-4f39-4092-87c3-92fa29547d03) covers the older API.

## Credits

Picsur was created by [Caramel](https://github.com/CaramelFur). This fork would not exist without the years of work that went into the original.

Thanks from the original project to everyone who supported it:

- @aldumil for once donating $5
- @mcmastererp for monthly donating $2 from March 2024 to October 2024
- @gander for monthly donating $5 from March 2024 to November 2024
- @TheSameCat2 for monthly donating $5 from November 2023 to May 2024
- @LordCrashWire for once donating $20
- @chennin for monthly donating $4 from June 2023 to September 2024
- @awg13 for once donating $10

## License

[GNU Affero General Public License v3.0](LICENSE)
