const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const {
  assertSubset,
  makeCases,
  parseArgs,
  parseMultipart,
  run,
  sample,
  verifyRequest
} = require('./runner.cjs');
const failureReporter = require('./failure_reporter.cjs');
const { makeGraphqlCases } = require('./graphql.cjs');

const TYPENAME = '__typename';

async function* events() {
  yield { type: 'test:pass', data: { name: 'passes' } };
  yield {
    type: 'test:fail',
    data: { name: 'fails', details: { error: { stack: 'failed assertion' } } }
  };
}

test('test reporter prints only failures', async () => {
  const output = [];
  for await (const line of failureReporter(events())) output.push(line);
  assert.deepEqual(output, ['FAIL fails\nfailed assertion\n']);
});

test('locked dependencies use the public npm registry', () => {
  const lock = JSON.parse(fs.readFileSync(path.join(__dirname, '../package-lock.json'), 'utf8'));
  for (const [name, dependency] of Object.entries(lock.packages)) {
    if (dependency.resolved) {
      assert.equal(new URL(dependency.resolved).origin, 'https://registry.npmjs.org', name);
    }
  }
});

test('sampler includes only required schema fields', () => {
  const schema = {
    type: 'object',
    required: ['requiredField'],
    properties: {
      optionalField: { type: 'string' },
      requiredField: { type: 'integer' },
      serverField: { type: 'string', readOnly: true }
    }
  };
  assert.deepEqual(sample({ openapi: '3.1.0' }, schema), { requiredField: 0 });
  assert.deepEqual(sample({ openapi: '3.1.0' }, schema, 'response'), { requiredField: 0 });
});

test('case generation samples OpenAPI references for request and response', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'contract-spec-'));
  try {
    const specFile = path.join(folder, 'example.json');
    fs.writeFileSync(
      specFile,
      JSON.stringify({
        openapi: '3.1.0',
        servers: [{ url: 'https://api.example.com/v1' }],
        paths: {
          '/items': {
            post: {
              operationId: 'createItem',
              requestBody: {
                content: {
                  'application/json': { schema: { $ref: '#/components/schemas/Item' } }
                }
              },
              responses: {
                201: {
                  content: {
                    'application/json': {
                      schema: { $ref: '#/components/schemas/Item' }
                    }
                  }
                },
                400: { description: 'Bad request' }
              }
            }
          }
        },
        components: {
          schemas: {
            Item: {
              type: 'object',
              required: ['name'],
              properties: {
                name: { type: 'string', example: 'sample' },
                extra: { type: 'boolean' }
              }
            }
          }
        }
      })
    );
    const cases = makeCases(specFile, true);
    assert.equal(cases.length, 2);
    assert.equal(cases[0].path, '/v1/items');
    assert.equal(cases[0].hasRequestBody, true);
    assert.equal(cases[0].requestMediaType, 'application/json');
    assert.deepEqual(cases[0].body, { name: 'sample' });
    assert.deepEqual(cases[0].response, { name: 'sample' });
    assert.equal(cases[1].status, 400);
    assert.equal(cases[1].hasRequestBody, true);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('case generation creates a binary multipart fixture from the upload schema', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'contract-spec-'));
  try {
    const specFile = path.join(folder, 'upload.json');
    fs.writeFileSync(
      specFile,
      JSON.stringify({
        openapi: '3.0.0',
        paths: {
          '/files': {
            post: {
              operationId: 'uploadFile',
              requestBody: {
                content: {
                  'multipart/form-data': {
                    schema: {
                      type: 'object',
                      properties: {
                        file: { type: 'string', format: 'binary' }
                      }
                    }
                  }
                }
              },
              responses: { 204: { description: 'Uploaded' } }
            }
          }
        }
      })
    );
    assert.equal(makeCases(specFile)[0].requestMediaType, 'multipart/form-data');
    assert.deepEqual(makeCases(specFile)[0].body, {
      mediaType: 'multipart/form-data',
      part: 'file',
      dataBase64: Buffer.from('contract-upload').toString('base64')
    });
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('case generation makes octet-stream bytes match Content-Length', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'contract-spec-'));
  try {
    const specFile = path.join(folder, 'upload.json');
    fs.writeFileSync(
      specFile,
      JSON.stringify({
        openapi: '3.0.0',
        paths: {
          '/video': {
            post: {
              operationId: 'uploadVideo',
              parameters: [
                { name: 'Content-Length', in: 'header', schema: { type: 'string' } },
                { name: 'Content-Type', in: 'header', schema: { type: 'string' } }
              ],
              requestBody: {
                content: {
                  'application/octet-stream': {
                    schema: { type: 'string', format: 'binary' }
                  }
                }
              },
              responses: { 200: { description: 'OK' } }
            }
          }
        }
      })
    );
    const fixture = makeCases(specFile)[0];
    assert.equal(fixture.requestMediaType, 'application/octet-stream');
    assert.equal(fixture.parameters[0].value, String(Buffer.byteLength('contract-upload')));
    assert.equal(fixture.parameters[1].value, 'application/octet-stream');
    assert.deepEqual(fixture.body, {
      mediaType: 'application/octet-stream',
      dataBase64: Buffer.from('contract-upload').toString('base64')
    });
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('case generation expects an empty POST body to have Content-Length zero', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'contract-spec-'));
  try {
    const specFile = path.join(folder, 'upload.json');
    fs.writeFileSync(
      specFile,
      JSON.stringify({
        openapi: '3.0.0',
        paths: {
          '/video/{video_id}/upload': {
            post: {
              operationId: 'uploadVideo',
              parameters: [
                { name: 'video_id', in: 'path', schema: { type: 'string' } },
                { name: 'Content-Length', in: 'header', schema: { type: 'string' } }
              ],
              responses: { 200: { description: 'OK' } }
            },
            get: {
              operationId: 'getVideo',
              parameters: [{ name: 'Content-Length', in: 'header', schema: { type: 'string' } }],
              responses: { 200: { description: 'OK' } }
            }
          }
        }
      })
    );
    const [fixture, getFixture] = makeCases(specFile);
    assert.equal(fixture.body, null);
    assert.equal(fixture.hasRequestBody, false);
    assert.equal(getFixture.hasRequestBody, false);
    assert.equal(fixture.parameters[1].value, '0');
    assert.equal(getFixture.parameters[0].value, 'string');
    verifyRequest(fixture, {
      method: 'POST',
      path: '/video/string/upload',
      headers: { authorization: 'Bearer contract-token', 'content-length': '0' },
      body: null
    });
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('request verification checks path, query, header, token and body', () => {
  const testCase = {
    method: 'POST',
    path: '/items/{item_id}',
    parameters: [
      { name: 'item_id', in: 'path', value: 'a/b' },
      { name: 'filter', in: 'query', value: 'active' },
      { name: 'X-Region', in: 'header', value: 'US' }
    ],
    body: { name: 'example' }
  };
  const request = {
    method: 'POST',
    path: '/items/a%2Fb?filter=active',
    headers: { authorization: 'Bearer contract-token', 'x-region': 'US' },
    body: { name: 'example' }
  };
  verifyRequest(testCase, request);
  assert.throws(
    () => verifyRequest(testCase, { ...request, body: { name: 'wrong' } }),
    /request body.name/
  );
  assert.throws(
    () => assertSubset({ limit: 1 }, {}, 'decoded response'),
    /decoded response: missing limit/
  );
});

test('request verification checks multipart content type and file bytes', () => {
  const body = {
    mediaType: 'multipart/form-data',
    part: 'file',
    dataBase64: Buffer.from('contract-upload').toString('base64')
  };
  const testCase = { method: 'POST', path: '/files', parameters: [], body };
  const request = {
    method: 'POST',
    path: '/files',
    headers: {
      authorization: 'Bearer contract-token',
      'content-type': 'multipart/form-data; boundary=test'
    },
    body
  };
  verifyRequest(testCase, request);
  assert.throws(
    () => verifyRequest(testCase, { ...request, body: { ...body, dataBase64: 'd3Jvbmc=' } }),
    /dataBase64/
  );
  assert.throws(
    () =>
      verifyRequest(testCase, {
        ...request,
        headers: { ...request.headers, 'content-type': 'application/json' }
      }),
    /content-type/
  );
});

test('typed GraphQL permits extra typenames but requires explicitly selected typenames', () => {
  const testCase = {
    id: 'graphql:User:typed',
    invocation: 'typed',
    method: 'POST',
    path: '/graphql',
    body: { query: 'query User { user { id nested { __typename name } } }', variables: {} }
  };
  const request = {
    method: 'POST',
    path: '/graphql',
    headers: { authorization: 'Bearer contract-token' },
    body: {
      query: 'query User { user { __typename id nested { __typename name } } }',
      variables: {}
    }
  };
  verifyRequest(testCase, request);
  assert.throws(
    () =>
      verifyRequest(testCase, {
        ...request,
        body: {
          ...request.body,
          query: 'query User { user { __typename id nested { name } } }'
        }
      }),
    /GraphQL query mismatch/
  );
  assert.throws(
    () => verifyRequest({ ...testCase, body: request.body }, { ...request, body: testCase.body }),
    /GraphQL query mismatch/
  );
  verifyRequest({ ...testCase, invocation: 'raw' }, { ...request, body: testCase.body });
  assert.throws(
    () => verifyRequest({ ...testCase, invocation: 'raw' }, request),
    /GraphQL query mismatch/
  );
});

test('GraphQL variable timestamps compare by instant without relaxing other strings', () => {
  const testCase = {
    id: 'graphql:UserBiddingActivity:typed',
    invocation: 'typed',
    method: 'POST',
    path: '/graphql',
    body: {
      query: 'query UserBiddingActivity($input: String) { userBiddingActivity(input: $input) }',
      variables: { input: { filter: { activeAfter: '2026-01-02T03:04:05+00:00' }, label: 'exact' } }
    }
  };
  const request = {
    method: 'POST',
    path: '/graphql',
    headers: { authorization: 'Bearer contract-token' },
    body: {
      query: testCase.body.query,
      variables: { input: { filter: { activeAfter: '2026-01-02T03:04:05.000Z' }, label: 'exact' } }
    }
  };
  verifyRequest(testCase, request);
  assert.throws(
    () =>
      verifyRequest(testCase, {
        ...request,
        body: {
          ...request.body,
          variables: { input: { filter: { activeAfter: '2026-01-02T03:04:06Z' }, label: 'exact' } }
        }
      }),
    /GraphQL variables.input.filter.activeAfter/
  );
  assert.throws(
    () =>
      verifyRequest(testCase, {
        ...request,
        body: {
          ...request.body,
          variables: { input: { filter: { activeAfter: 'not-a-date' }, label: 'exact' } }
        }
      }),
    /GraphQL variables.input.filter.activeAfter/
  );
  assert.throws(
    () =>
      verifyRequest(
        {
          ...testCase,
          body: {
            ...testCase.body,
            variables: { input: { filter: { activeAfter: '2026-01-02T03:04:05.0001Z' } } }
          }
        },
        {
          ...request,
          body: {
            ...request.body,
            variables: { input: { filter: { activeAfter: '2026-01-02T03:04:05.0002Z' } } }
          }
        }
      ),
    /GraphQL variables.input.filter.activeAfter/
  );
  assert.throws(
    () =>
      verifyRequest(testCase, {
        ...request,
        body: {
          ...request.body,
          variables: {
            input: { filter: { activeAfter: '2026-01-02T03:04:05.000Z' }, label: 'different' }
          }
        }
      }),
    /GraphQL variables.input.label/
  );
});

test('multipart parser preserves non-UTF-8 file bytes without a filename', async () => {
  const content = Buffer.from([0, 255, 65]);
  const bytes = Buffer.concat([
    Buffer.from('--test\r\nContent-Disposition: form-data; name="file"\r\n\r\n'),
    content,
    Buffer.from('\r\n--test--\r\n')
  ]);
  assert.deepEqual(
    await parseMultipart(bytes, { 'content-type': 'multipart/form-data; boundary=test' }, 'file'),
    {
      mediaType: 'multipart/form-data',
      part: 'file',
      dataBase64: content.toString('base64')
    }
  );
});

test('runner serves by case ID but fails a mismatched request', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'contract-run-'));
  try {
    const specFile = path.join(folder, 'example.json');
    fs.writeFileSync(
      specFile,
      JSON.stringify({
        openapi: '3.1.0',
        paths: {
          '/items': {
            get: {
              operationId: 'listItems',
              responses: {
                200: {
                  content: {
                    'application/json': {
                      schema: {
                        type: 'object',
                        required: ['total'],
                        properties: { total: { type: 'integer' } }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      })
    );
    const adapter =
      `const fs=require('node:fs'),http=require('node:http');` +
      `const manifest=JSON.parse(fs.readFileSync(process.env.CONTRACT_CASES));` +
      `const request=http.get({hostname:'127.0.0.1',port:manifest.port,path:'/wrong',` +
      `headers:{'X-Contract-Case-Id':manifest.cases[0].id}},response=>{let body='';` +
      `response.on('data',chunk=>body+=chunk);response.on('end',()=>{` +
      `fs.writeFileSync(process.env.CONTRACT_RESULTS,JSON.stringify([{response:JSON.parse(body)}]));});});` +
      `request.on('error',error=>{console.error(error);process.exitCode=1;});`;
    const result = spawnSync(
      process.execPath,
      [
        path.join(__dirname, 'runner.cjs'),
        '--spec-directory',
        folder,
        '--',
        process.execPath,
        '-e',
        adapter
      ],
      { encoding: 'utf8' }
    );
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /path: \/wrong != \/items/);
    assert.match(result.stdout, /::group::FAIL example:GET:\/items \(listItems\)/);
    assert.match(result.stdout, /Mock response: \{\s+"status": 200,\s+"body": \{\s+"total": 0/);
    assert.match(result.stdout, /SDK request: \{[\s\S]*"path": "\/wrong"/);
    assert.match(result.stdout, /SDK response: \{/);
    assert.match(
      result.stdout,
      /::endgroup::\n\n========== Summary[\s\S]*REST failed cases \(1\):/
    );
    const bottomFailure = result.stdout.split('REST failed cases (1):\n')[1];
    assert.match(bottomFailure, /::group::FAIL example:GET:\/items \(listItems\)/);
    assert.match(bottomFailure, /Mock request: \{/);
    assert.match(bottomFailure, /Mock response: \{/);
    assert.match(bottomFailure, /SDK request: \{/);
    assert.match(bottomFailure, /SDK response: \{/);
    assert.match(bottomFailure, /::endgroup::/);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

const guzzleAdapter = (wrongStatus, wrongBody) =>
  `const fs=require('node:fs'),http=require('node:http');` +
  `const manifest=JSON.parse(fs.readFileSync(process.env.CONTRACT_CASES));` +
  `(async()=>{const results=[];for(const testCase of manifest.cases){` +
  `const response=await new Promise((resolve,reject)=>http.get({hostname:'127.0.0.1',` +
  `port:manifest.port,path:'/items',headers:{'X-Contract-Case-Id':testCase.id,` +
  `Authorization:'Bearer contract-token'}},resolve).on('error',reject));` +
  `let raw='';for await(const chunk of response)raw+=chunk;` +
  `results.push(testCase.status>=400?{status:response.statusCode+${wrongStatus ? 1 : 0},` +
  `transportResponse:${wrongBody ? '{message:"wrong"}' : 'JSON.parse(raw)'}}:` +
  `{response:JSON.parse(raw)});}` +
  `fs.writeFileSync(process.env.CONTRACT_RESULTS,JSON.stringify(results));})().catch(error=>{` +
  `console.error(error);process.exitCode=1;});`;

test('runner checks Guzzle transport error status and body separately from decoded responses', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'contract-guzzle-'));
  try {
    const specFile = path.join(folder, 'example.json');
    fs.writeFileSync(
      specFile,
      JSON.stringify({
        openapi: '3.0.0',
        paths: {
          '/items': {
            get: {
              operationId: 'listItems',
              responses: {
                200: {
                  content: {
                    'application/json': {
                      schema: {
                        type: 'object',
                        required: ['total'],
                        properties: { total: { type: 'integer' } }
                      }
                    }
                  }
                },
                400: {
                  content: {
                    'application/json': {
                      schema: {
                        type: 'object',
                        required: ['message'],
                        properties: { message: { type: 'string' } }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      })
    );
    const logs = [];
    const originalLog = console.log;
    console.log = (message) => logs.push(message);
    try {
      assert.equal(
        await run([specFile], [process.execPath, '-e', guzzleAdapter(false, false)], true),
        0
      );
      const passingLog = logs.join('\n');
      assert.equal((passingLog.match(/::group::PASS/g) || []).length, 2);
      assert.ok(passingLog.indexOf('::group::PASS') < passingLog.indexOf('Summary'));
      assert.doesNotMatch(passingLog, /Failed cases/);
      logs.length = 0;
      assert.equal(
        await run([specFile], [process.execPath, '-e', guzzleAdapter(false, true)], true),
        1
      );
      const failedLog = logs.join('\n');
      assert.match(failedLog, /HTTP error response\.message: expected "string", got "wrong"/);
      assert.ok(failedLog.indexOf('::group::PASS') < failedLog.indexOf('::group::FAIL'));
      assert.ok(failedLog.indexOf('::group::FAIL') < failedLog.indexOf('Summary'));
      assert.ok(failedLog.indexOf('Summary') < failedLog.indexOf('REST failed cases (1):'));
      assert.equal(
        await run([specFile], [process.execPath, '-e', guzzleAdapter(true, false)], true),
        1
      );
      assert.match(logs.join('\n'), /SDK error status: 401 != 400/);
    } finally {
      console.log = originalLog;
    }
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('GraphQL Decimal fixtures use string-encoded values', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'contract-decimal-'));
  try {
    const schema = path.join(folder, 'schema.graphqls');
    const operations = path.join(folder, 'operations');
    fs.mkdirSync(operations);
    fs.writeFileSync(
      schema,
      'scalar Decimal scalar Long type Query { item(value: Decimal): Item! } type Item { value: Decimal! count: Long! }'
    );
    fs.writeFileSync(
      path.join(operations, 'item.graphql'),
      'query GetItem($value: Decimal) { item(value: $value) { value count } }'
    );
    const [typed, raw] = await makeGraphqlCases(operations, schema);
    assert.deepEqual(typed.body.variables, { value: '1' });
    assert.deepEqual(raw.body.variables, { value: '1' });
    assert.deepEqual(typed.response.data.item, { value: '1', count: 1 });
    assert.deepEqual(raw.response.data.item, { value: '1', count: 1 });
    assert.equal(typed.mockResponse.data.item.value, '1');
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('GraphQL fixtures include optional variables and fields without recursive inputs', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'contract-optional-'));
  try {
    const schema = path.join(folder, 'schema.graphqls');
    const operations = path.join(folder, 'operations');
    fs.mkdirSync(operations);
    fs.writeFileSync(
      schema,
      'input Options { required: ID! optional: String nested: NestedInput next: Options } ' +
        'input NestedInput { flag: Boolean } type Query { item(options: Options, limit: Int): String! }'
    );
    fs.writeFileSync(
      path.join(operations, 'item.graphql'),
      'query GetItem($options: Options, $limit: Int) { item(options: $options, limit: $limit) }'
    );
    const cases = await makeGraphqlCases(operations, schema);
    for (const fixture of cases) {
      assert.deepEqual(fixture.body.variables, {
        options: { required: 'contract-value', optional: 'contract-value', nested: { flag: true } },
        limit: 1
      });
    }
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('GraphQL fixtures cover every selected union member', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'contract-union-'));
  try {
    const schema = path.join(folder, 'schema.graphqls');
    const operations = path.join(folder, 'operations');
    fs.mkdirSync(operations);
    fs.writeFileSync(
      schema,
      'type Query { item: ItemResult! } union ItemResult = ItemError | Item ' +
        'type ItemError { message: String! } type Item { id: ID! }'
    );
    fs.writeFileSync(
      path.join(operations, 'item.graphql'),
      'query GetItem { item { __typename ... on Item { id } ... on ItemError { message } } }'
    );
    const cases = await makeGraphqlCases(operations, schema);
    assert.deepEqual(
      cases.map((fixture) => fixture.id),
      [
        'graphql:GetItem:1:typed',
        'graphql:GetItem:1:raw',
        'graphql:GetItem:2:typed',
        'graphql:GetItem:2:raw'
      ]
    );
    assert.deepEqual(cases[0].response.data.item, {
      __typename: 'ItemError',
      message: 'contract-value'
    });
    assert.deepEqual(cases[2].response.data.item, { __typename: 'Item', id: 'contract-id' });
    assert.deepEqual(cases[2].mockResponse.data.item, cases[2].response.data.item);
    const adapter =
      `const fs=require('node:fs'),http=require('node:http');` +
      `const manifest=JSON.parse(fs.readFileSync(process.env.CONTRACT_CASES));` +
      `(async()=>{const results=[];for(const fixture of manifest.cases){` +
      `const headers={Authorization:'Bearer contract-token','Content-Type':'application/json'};` +
      `if(fixture.invocation==='raw')headers['X-Contract-Case-Id']=fixture.id;` +
      `const body=JSON.stringify({...fixture.body,operationName:fixture.operationId});` +
      `const response=await new Promise((resolve,reject)=>{const request=http.request({` +
      `hostname:'127.0.0.1',port:manifest.port,path:'/graphql',method:'POST',headers},resolve);` +
      `request.on('error',reject);request.end(body)});` +
      `let raw='';for await(const chunk of response)raw+=chunk;` +
      `const data=JSON.parse(raw).data;results.push({response:fixture.invocation==='typed'` +
      `?data.item:data});}` +
      `fs.writeFileSync(process.env.CONTRACT_RESULTS,JSON.stringify(results));})().catch(error=>{` +
      `console.error(error);process.exitCode=1;});`;
    const originalLog = console.log;
    console.log = () => {};
    try {
      assert.equal(await run([], [process.execPath, '-e', adapter], false, operations, schema), 0);
    } finally {
      console.log = originalLog;
    }
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('GraphQL fixtures enumerate outer unions without expanding nested unions', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'contract-nested-union-'));
  try {
    const schema = path.join(folder, 'schema.graphqls');
    const operations = path.join(folder, 'operations');
    fs.mkdirSync(operations);
    fs.writeFileSync(
      schema,
      'type Query { item: ItemResult! } union ItemResult = ItemError | Item ' +
        'type ItemError { message: String! } type Item { detail: Detail! } ' +
        'union Detail = First | Second type First { id: ID! } type Second { name: String! }'
    );
    fs.writeFileSync(
      path.join(operations, 'item.graphql'),
      'query GetItem { item { __typename ... on ItemError { message } ' +
        '... on Item { detail { __typename ... on First { id } ... on Second { name } } } } }'
    );
    const cases = await makeGraphqlCases(operations, schema);
    assert.deepEqual(
      cases.map((fixture) => fixture.id),
      [
        'graphql:GetItem:1:typed',
        'graphql:GetItem:1:raw',
        'graphql:GetItem:2:typed',
        'graphql:GetItem:2:raw'
      ]
    );
    assert.deepEqual(cases[0].response.data.item, {
      __typename: 'ItemError',
      message: 'contract-value'
    });
    assert.ok(['First', 'Second'].includes(cases[2].response.data.item.detail[TYPENAME]));
    assert.deepEqual(cases[2].mockResponse.data.item, cases[2].response.data.item);
    assert.deepEqual(await makeGraphqlCases(operations, schema), cases);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('GraphQL fixtures keep unions inside named fragments nested', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'contract-fragment-union-'));
  try {
    const schema = path.join(folder, 'schema.graphqls');
    const operations = path.join(folder, 'operations');
    fs.mkdirSync(operations);
    fs.writeFileSync(
      schema,
      'type Query { item: ItemResult! } union ItemResult = ItemError | Item ' +
        'type ItemError { message: String! } type Item { detail: Detail! } ' +
        'union Detail = First | Second type First { id: ID! } type Second { name: String! }'
    );
    fs.writeFileSync(
      path.join(operations, 'item.graphql'),
      'query FindItem { item { __typename ... on ItemError { message } ...ItemFields } } ' +
        'fragment ItemFields on Item { detail { __typename ... on First { id } ' +
        '... on Second { name } } }'
    );
    const cases = await makeGraphqlCases(operations, schema);
    assert.deepEqual(
      cases.map((fixture) => fixture.id),
      [
        'graphql:FindItem:1:typed',
        'graphql:FindItem:1:raw',
        'graphql:FindItem:2:typed',
        'graphql:FindItem:2:raw'
      ]
    );
    assert.deepEqual(cases[2].response.data.item.detail, {
      __typename: 'Second',
      name: 'contract-value'
    });
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('GraphQL union fixtures choose interface implementations consistently', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'contract-interface-union-'));
  try {
    const schema = path.join(folder, 'schema.graphqls');
    const operations = path.join(folder, 'operations');
    fs.mkdirSync(operations);
    fs.writeFileSync(
      schema,
      'type Query { item: Node! } interface Node { result: Result! } ' +
        'type First implements Node { result: Result! } type Second implements Node { result: Result! } ' +
        'union Result = Success | Failure type Success { id: ID! } type Failure { message: String! }'
    );
    fs.writeFileSync(
      path.join(operations, 'item.graphql'),
      'query GetItem { item { __typename result { __typename ' +
        '... on Success { id } ... on Failure { message } } } }'
    );
    const first = await makeGraphqlCases(operations, schema);
    const second = await makeGraphqlCases(operations, schema);
    assert.deepEqual(first, second);
    assert.deepEqual(
      first
        .filter((fixture) => fixture.invocation === 'typed')
        .map((fixture) => fixture.response.data.item.result[TYPENAME]),
      ['Success', 'Failure']
    );
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('GraphQL fixtures exercise mock HTTP and decoded SDK results', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'contract-graphql-'));
  try {
    const schema = path.join(folder, 'schema.graphqls');
    const operations = path.join(folder, 'operations');
    fs.mkdirSync(operations);
    fs.writeFileSync(
      schema,
      'type Query { item(id: ID!): Item! } type Item { id: ID! name: String! }'
    );
    fs.writeFileSync(
      path.join(operations, 'item.graphql'),
      'query GetItem($id: ID!) { item(id: $id) { id name } }'
    );
    const [fixture, rawFixture] = await makeGraphqlCases(operations, schema);
    assert.equal(fixture.id, 'graphql:GetItem:typed');
    assert.equal(rawFixture.id, 'graphql:GetItem:raw');
    assert.equal(fixture.rootField, 'item');
    assert.equal(fixture.documentStem, 'item');
    assert.deepEqual(rawFixture.body, fixture.body);
    assert.deepEqual(rawFixture.response, fixture.response);
    assert.deepEqual(fixture.body.variables, { id: 'contract-value' });
    assert.deepEqual(fixture.response, {
      data: { item: { id: 'contract-id', name: 'contract-value' } }
    });
    fs.writeFileSync(
      path.join(operations, 'item.graphql'),
      'query GetItem($id: ID!) { item(id: $id) { ...Fields } }\n' +
        'query GetOther { item(id: "other") { id } }\nfragment Fields on Item { id name }'
    );
    const [first, , second] = await makeGraphqlCases(operations, schema);
    assert.match(first.body.query, /fragment Fields/);
    assert.doesNotMatch(first.body.query, /GetOther/);
    assert.doesNotMatch(second.body.query, /GetItem|fragment Fields/);
    fs.writeFileSync(
      path.join(operations, 'item.graphql'),
      'query GetItem($id: ID!) { item(id: $id) { id name } }'
    );
    const adapter =
      `const fs=require('node:fs'),http=require('node:http');` +
      `const manifest=JSON.parse(fs.readFileSync(process.env.CONTRACT_CASES));` +
      `const change=process.argv[1];(async()=>{const results=[];for(const fixture of manifest.cases){` +
      `if(!fixture.invocation){const response=await new Promise((resolve,reject)=>http.get({` +
      `hostname:'127.0.0.1',port:manifest.port,path:fixture.path,headers:{Authorization:'Bearer contract-token',` +
      `'X-Contract-Case-Id':fixture.id}},resolve).on('error',reject));` +
      `let raw='';for await(const chunk of response)raw+=chunk;results.push({response:JSON.parse(raw)});continue;}` +
      `const body=JSON.stringify({...fixture.body,operationName:fixture.operationId,` +
      `query:change==='query'&&fixture.invocation==='raw'?'query Wrong { item(id:"x") { id } }':fixture.body.query});` +
      `const headers={Authorization:'Bearer contract-token','Content-Type':'application/json'};` +
      `if(fixture.invocation==='raw')headers['X-Contract-Case-Id']=fixture.id;` +
      `const response=await new Promise((resolve,reject)=>{const request=http.request({hostname:'127.0.0.1',` +
      `port:manifest.port,path:'/graphql',method:'POST',headers},resolve);request.on('error',reject);request.end(body)});` +
      `let raw='';for await(const chunk of response)raw+=chunk;const data=JSON.parse(raw).data;` +
      `const typed=fixture.invocation==='typed';` +
      `results.push({response:change==='result'&&!typed||change==='typed-result'&&typed?{}:` +
      `change==='typed-value'&&typed?{...data.item,id:'wrong-id'}:` +
      `change==='typed-type'&&typed?{...data.item,id:42}:typed?data.item:data});}` +
      `fs.writeFileSync(process.env.CONTRACT_RESULTS,JSON.stringify(results));})().catch(error=>{` +
      `console.error(error);process.exitCode=1;});`;
    const logs = [];
    const originalLog = console.log;
    console.log = (line) => logs.push(line);
    try {
      for (const [change, expected, code] of [
        ['ok', /::group::PASS graphql:GetItem:typed[\s\S]*::group::PASS graphql:GetItem:raw/, 0],
        ['query', /GraphQL query mismatch/, 1],
        ['result', /decoded response: missing item/, 1],
        ['typed-result', /decoded response: missing id/, 1],
        ['typed-value', /decoded response\.id: expected "contract-id", got "wrong-id"/, 1],
        ['typed-type', /decoded response\.id: expected "contract-id", got 42/, 1]
      ]) {
        logs.length = 0;
        assert.equal(
          await run([], [process.execPath, '-e', adapter, change], false, operations, schema),
          code
        );
        const output = logs.join('\n');
        assert.match(output, expected);
        assert.match(output, /========== GraphQL cases ==========/);
        assert.match(output, /GraphQL: 2 cases \(\d passed, \d failed\)/);
        assert.match(
          output,
          change.startsWith('typed-') ? /  typed: 0\/1 passed/ : /  typed: 1\/1 passed/
        );
        if (change.startsWith('typed-')) assert.match(output, /  raw: 1\/1 passed/);
        assert.match(output, /SDK function: typed wrapper for GetItem/);
        assert.match(output, /SDK function: executeRawUnsafe \(raw\)/);
        assert.match(output, /Mock request:.*Mock response:.*SDK request:.*SDK response:/s);
      }
      const specFile = path.join(folder, 'items.json');
      fs.writeFileSync(
        specFile,
        JSON.stringify({
          openapi: '3.1.0',
          paths: {
            '/items': {
              get: {
                operationId: 'listItems',
                responses: {
                  200: {
                    content: {
                      'application/json': {
                        schema: {
                          type: 'object',
                          required: ['total'],
                          properties: { total: { type: 'integer' } }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        })
      );
      logs.length = 0;
      assert.equal(
        await run([specFile], [process.execPath, '-e', adapter, 'ok'], false, operations, schema),
        0
      );
      const combined = logs.join('\n');
      assert.ok(
        combined.indexOf('========== REST cases ==========') <
          combined.indexOf('========== GraphQL cases ==========')
      );
      assert.match(combined, /REST: 1 cases \(1 passed, 0 failed\)/);
      assert.match(combined, /GraphQL: 2 cases \(2 passed, 0 failed\)/);
    } finally {
      console.log = originalLog;
    }
    fs.writeFileSync(path.join(operations, 'item.graphql'), 'query GetItem { missing }');
    await assert.rejects(makeGraphqlCases(operations, schema), /Cannot query field "missing"/);
    fs.writeFileSync(
      path.join(operations, 'item.graphql'),
      'query GetItem { first: item(id: "a") { id } second: item(id: "b") { name } }'
    );
    await assert.rejects(makeGraphqlCases(operations, schema), /Expected one root field/);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('runner CLI requires definitions and an adapter command', () => {
  assert.deepEqual(parseArgs(['--errors', '--spec', 'a.json', '--', 'java']), {
    specs: ['a.json'],
    includeErrors: true,
    adapter: ['java']
  });
  assert.throws(() => parseArgs(['--spec', 'a.json']), /Usage:/);
  assert.deepEqual(
    parseArgs([
      '--graphql-operations',
      'operations',
      '--graphql-schema',
      'schema.graphqls',
      '--',
      'java'
    ]),
    {
      specs: [],
      includeErrors: false,
      adapter: ['java'],
      graphqlOperations: 'operations',
      graphqlSchema: 'schema.graphqls'
    }
  );
  assert.throws(
    () => parseArgs(['--graphql-operations', 'operations', '--', 'java']),
    /both --graphql/
  );
});

test('runner CLI recursively expands and sorts a spec directory', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'contract-specs-'));
  try {
    fs.mkdirSync(path.join(folder, 'nested'));
    for (const file of ['z.json', 'nested/b.json', 'nested/a.json', 'ignored.yaml']) {
      fs.writeFileSync(path.join(folder, file), '{}');
    }
    assert.deepEqual(parseArgs(['--errors', '--spec-directory', folder, '--', 'java']), {
      specs: ['nested/a.json', 'nested/b.json', 'z.json'].map((file) => path.join(folder, file)),
      includeErrors: true,
      adapter: ['java']
    });
    assert.throws(
      () => parseArgs(['--spec', 'a.json', '--spec-directory', folder, '--', 'java']),
      /either --spec-directory or --spec/
    );
    assert.throws(
      () => parseArgs(['--spec-directory', folder, '--spec-directory', folder, '--', 'java']),
      /only once/
    );
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('runner CLI rejects empty or missing spec directories', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'contract-specs-'));
  try {
    assert.throws(
      () => parseArgs(['--spec-directory', folder, '--', 'java']),
      /No OpenAPI JSON specs found/
    );
    assert.throws(
      () => parseArgs(['--spec-directory', path.join(folder, 'missing'), '--', 'java']),
      /Spec directory not found/
    );
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});
