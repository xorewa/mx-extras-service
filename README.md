Lite extras microservice API for MultiversX

## Quick start

1. Run `npm install` in the project directory
2. Optionally make edits to `config/config.yaml` and/or `.env` files
3. Start the faucet app via `npm run start:faucet` after setting the environment (for example: `NODE_ENV=testnet npm run start:faucet`)

## Dependencies

1. Redis Server is required to be installed [docs](https://redis.io/)

You can run `docker-compose up` (or `docker-compose up -d` as detached) in a separate terminal to use a local Docker container for all these dependencies.

After running the sample, you can stop the Docker container with `docker-compose down`

## Available Features / Modules

### `Public API`

Endpoints that can be used by anyone (public endpoints).

### `Grafana dashboard`

You can find a predefined Grafana dashboard with basic metrics at [http://localhost:3010](http://localhost:3010)

Use `admin` for user and password fields. Then navigate to `Dashboards` -> `Template Service`

## Available Scripts

This is a MultiversX project built on Nest.js framework.

### Environment variables

In order to simplify the scripts, the templates will use the following environment variables:

- `NODE_ENV`

**Description**: Defines the environment in which the application runs. This influences various configuration settings.

**Possible Values**: `mainnet`, `testnet`, `devnet`, `infra`

**Usage**: Determines the environment-specific configurations and behaviors of the application.

- `NODE_APP`

**Description**: Specifies which part of the application to start.

**Possible Values**: `faucet`

**Usage**: Selects the specific application module to run.

- `NODE_DEBUG`

**Description**: Enables or disables development debug mode.

**Possible Values**: `true`, `false`

**Usage**: When set to true, the application starts in debug mode, useful for development.

- `NODE_WATCH`

**Description**: Enables or disables development watch mode.

**Possible Values**: `true`, `false`

**Usage**: When set to true, the application starts in watch mode, which automatically reloads the app on code changes.


### `npm run start:faucet`

Runs the app in the production mode.
Make requests to [http://localhost:3000](http://localhost:3000).

Redis Server is required to be installed.

## Running the faucet

```bash
# development watch mode on devnet
$ NODE_ENV=devnet NODE_APP=faucet NODE_WATCH=true npm run start
or
$ NODE_ENV=devnet NODE_WATCH=true npm run start:faucet

# development debug mode on devnet
$ NODE_ENV=devnet NODE_APP=faucet NODE_DEBUG=true npm run start
or
$ NODE_ENV=devnet NODE_DEBUG=true npm run start:faucet

# development mode
$ NODE_ENV=devnet NODE_APP=faucet npm run start
or
$ NODE_ENV=devnet npm run start:faucet

# production mode
$ NODE_ENV=mainnet NODE_APP=faucet npm run start
or
$ NODE_ENV=mainnet npm run start:faucet
```

### `npm run test`

```bash
# unit tests
$ npm run test

# e2e tests
$ npm run test:e2e

# test coverage
$ npm run test:cov
```

### Optional wallet Tools API

The Extras instance can additionally serve the wallet's passkey verification
and MultiSig board registry. Set the following variables on **your** service:

- `TOOLS_DATABASE_URL`: PostgreSQL connection string, supplied as a deployment secret.
- `TOOLS_PASSKEY_ORIGIN`: exact HTTPS origin of the wallet.
- `TOOLS_PASSKEY_RP_ID`: relying party ID for that wallet origin.
- `NETWORK`: the network served by this Extras instance.

Include the wallet origin in the existing Native Auth/CORS accepted-origins
configuration. The wallet's matching network-specific Tools API URL must point
to this service. The modules do not require a database for faucet-only operation.
When configured, the additive schema is created transactionally at startup.
Use a separate isolated database for each deployment and back up its public
credential records and board associations. No wallet signing key or passkey PRF
output is stored.

The endpoints are `GET /passkeys/challenge`, `POST /passkeys/register/verify`,
`POST /passkeys/authentication/verify`, and authenticated
`GET/POST /multisig/contract`, `DELETE /multisig/contract/:id`.
Passkey assertions verify public WebAuthn credentials; they are not a substitute
for a wallet's blockchain Native Auth signature. Board associations are scoped
to the authenticated blockchain account and the service's network.
