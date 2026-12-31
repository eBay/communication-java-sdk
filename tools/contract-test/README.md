# SDK contract regression

A language-neutral runner generates deterministic fixtures from OpenAPI specs
and, when present, GraphQL schemas and operations. It starts a loopback mock server and runs an SDK adapter that calls public
SDK methods against it. It then checks the requests the SDK sent and the
results it decoded — no production credentials or live eBay calls needed.

## Workflow layout

From the repository root:

```text
.github/
|-- workflows/
|   |-- contract-regression.yml   Java CI entry point
|   `-- java-contract.yml         Reusable Java job
`-- actions/contract-test/
    `-- action.yml                Node setup, self-tests, runner launch
tools/contract-test/
|-- lib/
|   |-- runner.cjs                Fixtures, mock, and comparison
|   |-- graphql.cjs               GraphQL fixtures
|   `-- test_runner.cjs           Runner tests
|-- adapters/java/                Public Java SDK calls
`-- gradle/
    `-- contract.init.gradle      Java adapter build setup
```

> **Key point:** [`contract-regression.yml`](../../.github/workflows/contract-regression.yml)
> calls the reusable [`java-contract.yml`](../../.github/workflows/java-contract.yml),
> which prepares the Java SDK before invoking the shared
> [`action.yml`](../../.github/actions/contract-test/action.yml).

## High-level execution flow

The sequence below shows the main path for a case that sends an HTTP request.

```mermaid
sequenceDiagram
  participant C as CI action or local CLI
  participant R as Runner and mock
  participant A as SDK adapter
  participant S as Public SDK

  C->>R: Run with selected specs and adapter command
  R->>R: Generate fixtures and start loopback mock
  R->>A: Spawn with case manifest and results path
  loop Cases in order
    A->>S: Invoke public SDK method
    S->>R: HTTP request to mock
    R-->>S: Fixture HTTP response
    S-->>A: Decoded result or exception
    A->>A: Record result
  end
  A-->>R: Write results and exit
  R->>R: Compare requests and results against fixtures
  R-->>C: Case summary and exit code
```

> **Key point:** The mock lives inside the runner; the adapter is a separate
> process. `CONTRACT_CASES` and `CONTRACT_RESULTS` are file paths passed to it.

## Validation and comparison

```mermaid
flowchart LR
  Spec[OpenAPI specs] --> Fixture[Generated fixtures]
  Fixture --> Mock[Loopback mock]
  SDK[Public SDK] --> Mock
  Mock --> Request[Recorded requests]
  SDK --> Result[Decoded results]
  Fixture --> Check[Runner comparison]
  Request --> Check
  Result --> Check
  Check --> Verdict[PASS or FAIL]
```

> **Key point:** The mock serves responses; the runner compares evidence only
> after the adapter exits.

1. **Generate cases.** For each operation, use the lowest 2xx response;
   `--errors` adds the lowest declared 4xx. Ajv validates schema-sampled
   values; binary upload bytes use fixed test data.
2. **Serve and record.** The mock selects a fixture by `X-Contract-Case-Id`
   and records the request. Unknown or duplicate IDs receive 500. The mock
   does not validate the request.
3. **Call the SDK.** The adapter records the decoded response, 4xx status and
   decoded body when available, or an error for each case.
4. **Compare.** After the adapter exits, the runner checks the recorded HTTP
   request and SDK result against each fixture. Missing requests or results,
   adapter failures, unexpected IDs, and mismatched counts fail the run.

**Compared:** HTTP method, path, declared query/header values, bearer token,
non-null request body, and non-null expected response fields. For 4xx cases,
the status is also checked. Objects may have extra fields; arrays must match
in length and order. Extra query parameters and headers are allowed.

**Not directly compared:** null expected bodies, success status, and mock
response headers. `Content-Type`/`Accept` are not ordinary header checks;
binary and multipart bodies do check the `Content-Type` prefix. Actions logs
separate REST and GraphQL cases with visible headings and collapsible `PASS`/`FAIL`
entries. Each section has its own summary and failed-case list; the GraphQL
summary also splits typed and raw results. Expand a case in either
list to inspect its mock
request/response and SDK request/response (recorded request headers are filtered,
but fixture values are logged). Runner unit tests print only failures. Do not
put secrets in contract specs.

## SDK integration

```mermaid
flowchart LR
  subgraph SDKRepos[Each SDK repo]
    JavaSDK[Java SDK, specs, caller workflow]
  end
  subgraph SharedRepo[Shared contract-test repo]
    JavaJob[java-contract.yml]
    Action[contract-test action]
    Runner[Runner and mock]
    JavaAdapter[Java adapter]
    JavaJob --> Action
    Action --> Runner
    Runner --> JavaAdapter
  end
  JavaSDK --> JavaJob
```

> **Key point:** The Java SDK owns its specs and caller workflow. This payload
> supplies the Java reusable workflow, adapter, and Gradle init script alongside
> the shared action and runner.

### Java

#### Integration

Add a caller workflow with your own triggers:

```yaml
jobs:
  contract:
    uses: ./.github/workflows/java-contract.yml
    with:
      include-errors: ${{ inputs.include-errors || false }}
```

- **Workflow:** Defaults to `spec-directory: specs/openapi`, `sdk-project: ':'`,
  and success cases only. Override via `with`. The distributed workflow loads
  the local shared action and runner.
- **Discovery:** The adapter selects the unique facade/configuration pair from
  compiled SDK classes. If more than one pair matches, pass `client-class` and/or
  `config-class` (fully qualified names) as workflow inputs; locally set
  `CONTRACT_JAVA_CLIENT_CLASS` and/or `CONTRACT_JAVA_CONFIG_CLASS`.
- **SDK shape:** The shared adapter discovers compiled classes. It needs a
  configuration with a no-arg constructor, base-URL getters, a constructor
  accepting its base URLs followed by `Collection<String> allowedHosts`, and
  `setAccessToken(String)`. SDK classes must retain Java parameter names. The
  adapter redirects each default base URL to the local mock and trusts its
  loopback host. It also needs an
  `AutoCloseable` facade exposing REST clients through public fields or
  `get...` methods, and `CompletableFuture` methods with a `requestOptions`
  type supporting `addHeader(String, String)`. Bodies use Kiota `Parsable` or
  `byte[]` for uploads.
- **Binding:** `operationId + "Async"` selects the SDK method; arguments must
  map to declared path, query, header, or body inputs. Ambiguous clients are
  matched against the spec filename. Other SDK conventions need a custom adapter.

#### Run locally

Requires Java 17+, Node.js 22+, and Gradle. From the SDK repository root:

```bash
npm ci --prefix tools/contract-test
node --test tools/contract-test/lib/test_runner.cjs
export CONTRACT_JAVA_ADAPTER_SOURCE="$PWD/tools/contract-test/adapters/java"
node tools/contract-test/lib/runner.cjs \
  --spec-directory specs/openapi \
  -- ./gradlew --init-script tools/contract-test/gradle/contract.init.gradle \
  contractTestAdapter --no-daemon --quiet
```

The init script compiles the adapter and turns on Java parameter names for
this run only; neither is included in the published SDK package.

**Spec selection** (CLI flag / equivalent action input):

- `--spec-directory <dir>` / `spec-directory` — every JSON spec under a directory.
- `--spec <file>` (repeatable) / `specs` (space-separated) — an explicit subset. Don't combine with the above.
- `--errors` / `include-errors: true` — also exercise one declared 4xx response per operation.
- `--graphql-operations <dir>` / `graphql-operations` — recursively scan SDK `.graphql` operations (workflow default: `src/main/graphql/operations`).
- `--graphql-schema <file>` / `graphql-schema` — base schema SDL under `specs` (workflow default: `specs/eBay_Graph.graphqls`).

The reusable Java workflow uses these defaults automatically. If the base schema
does not exist, the action logs `SKIP GraphQL` and runs the REST cases only.
When a schema exists, a missing or invalid operations directory fails the run.
Override both paths together if the SDK uses a different layout:

```yaml
with:
  spec-directory: specs/openapi
  graphql-operations: src/main/graphql/operations
  graphql-schema: specs/eBay_Graph.graphqls
```

Use `spec-directory: ''` to run only GraphQL cases. The CLI equivalent is:

```bash
node tools/contract-test/lib/runner.cjs \
  --graphql-operations src/main/graphql/operations \
  --graphql-schema specs/eBay_Graph.graphqls \
  -- ./gradlew --init-script tools/contract-test/gradle/contract.init.gradle \
  contractTestAdapter --no-daemon --quiet
```

GraphQL operations with one root field are validated against the schema. `graphql`
and `@graphql-tools/mock` generate deterministic variables and response data for
each reachable outer union member branch (or one fixture without such unions).
Each fixture runs twice, first through the generated typed
`graphQL.<operation>Async` method (via its Java `Future` bridge), then through
`graphQL.executeRawUnsafe`. The runner compares each SDK POST `/graphql` query,
variables, bearer token, and decoded result with the same mock response. Logs
name the invoked function and show mock and SDK requests and responses for both
cases. GraphQL error responses are not exercised. No live credentials are needed.

### Adapter protocol

The Java adapter uses the shared case manifest and result format:

- **Input (`CONTRACT_CASES`):** Path to `{ "port": 12345, "cases": [...] }`.
  Each case contains its unique `id`, `operationId`, method, path, parameters,
  `hasRequestBody`, body, expected status/response, and response headers.
  Binary bodies carry `dataBase64`.
- **Output (`CONTRACT_RESULTS`):** Path to a JSON array, one result per case in
  order: `{ "response": ... }`, `{ "status": <4xx>, "response": ... }`, or
  `{ "error": "reason" }`. Record per-case failures and continue with later
  cases; setup failures may abort the adapter.
- **Adapter contract:** Call the public SDK on `http://127.0.0.1:<port>` using
  bearer `contract-token` and `X-Contract-Case-Id: <id>`. Report the SDK-decoded
  response, never the expected fixture. Function names and method discovery
  are up to the adapter; it must not make HTTP calls directly.

Pass the adapter command to the runner after `--`.

### Limits

- **Scope:** One required-field success fixture per operation; `--errors`
  adds its first 4xx. `readOnly`/`writeOnly` fields are skipped. Optional-field
  combinations, other statuses, and pagination aren't covered. `204`
  has no body; a bare `type: object` response is counted but not compared.
  Only GET, POST, PUT, PATCH, and DELETE are selected; a selected operation
  without a 2xx response fails case generation.
- **Uploads:** Binary tests need `multipart/form-data` with a binary part, or
  `application/octet-stream` with a binary schema. Fixed bytes are checked
  against what's received; extra required multipart fields aren't fully sampled.
