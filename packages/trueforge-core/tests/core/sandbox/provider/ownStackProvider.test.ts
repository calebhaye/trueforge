import { OwnStackSandboxProvider } from '../../../../src/core/sandbox/provider/OwnStackProvider';
import {
  SandboxFileNotFoundError,
  SandboxFileTooLargeError,
  SandboxNotAvailableError,
} from '../../../../src/core/sandbox/SandboxErrors';
import { makeSilentLogger } from '../../harnessMocks';

const AGENT_ID = 'a1b2c3d4e5f6';

function makeProvider(fileMaxBytesForDownload = 1024): OwnStackSandboxProvider {
  return new OwnStackSandboxProvider({
    controlPlaneUrl: 'https://api.ownstack.org/',
    apiToken: 'test-token',
    agentId: AGENT_ID,
    fileMaxBytesForDownload,
    logger: makeSilentLogger(),
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function mockFetch(impl: (url: string, init?: RequestInit) => Promise<Response>): jest.Mock {
  const fn = jest.fn((input: string | URL | Request, init?: RequestInit) => impl(String(input), init));
  global.fetch = fn as unknown as typeof fetch;
  return fn;
}

describe('OwnStackSandboxProvider', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  describe('lifecycle', () => {
    it('reports the image ready without any network call, since the toolchain is preinstalled', async () => {
      const fetchMock = mockFetch(() => Promise.resolve(jsonResponse({})));
      await expect(makeProvider().buildImage()).resolves.toEqual({ status: 'ready', reason: null, metadata: null });
      await expect(makeProvider().getImageBuildStatus()).resolves.toEqual({
        status: 'ready',
        reason: null,
        metadata: null,
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('returns the configured agent as the sandbox rather than allocating one', async () => {
      await expect(makeProvider().createSandbox()).resolves.toEqual({ sandboxId: AGENT_ID });
    });
  });

  describe('exec', () => {
    it('posts to the agent exec endpoint with a bearer token and no trailing-slash duplication', async () => {
      const fetchMock = mockFetch(() =>
        Promise.resolve(
          jsonResponse({ exit_code: 0, stdout: 'ok', stderr: '', timed_out: false, truncated: false, duration_ms: 5 }),
        ),
      );
      await makeProvider().exec({ sandboxId: AGENT_ID, command: 'echo ok' });
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(`https://api.ownstack.org/api/agents/${AGENT_ID}/exec`);
      expect((init.headers as Record<string, string>)['Authorization']).toBe('Bearer test-token');
      expect(JSON.parse(init.body as string)).toMatchObject({ command: 'echo ok', timeout_seconds: 120 });
    });

    it('treats a non-zero exit code as a successful call, not an infra failure', async () => {
      mockFetch(() =>
        Promise.resolve(
          jsonResponse({
            exit_code: 2,
            stdout: 'out',
            stderr: 'bad',
            timed_out: false,
            truncated: false,
            duration_ms: 1,
          }),
        ),
      );
      const result = await makeProvider().exec({ sandboxId: AGENT_ID, command: 'false' });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.response.exitCode).toBe(2);
        expect(result.response.result).toBe('out\nbad');
      }
    });

    it('keeps stderr rather than dropping it, since a failing build often only writes there', async () => {
      mockFetch(() =>
        Promise.resolve(
          jsonResponse({
            exit_code: 1,
            stdout: '',
            stderr: 'compile error',
            timed_out: false,
            truncated: false,
            duration_ms: 1,
          }),
        ),
      );
      const result = await makeProvider().exec({ sandboxId: AGENT_ID, command: 'make' });
      expect(result.success && result.response.result).toBe('compile error');
    });

    it('marks truncated output so the agent does not read a cut-off log as complete', async () => {
      mockFetch(() =>
        Promise.resolve(
          jsonResponse({
            exit_code: 0,
            stdout: 'partial',
            stderr: '',
            timed_out: false,
            truncated: true,
            duration_ms: 1,
          }),
        ),
      );
      const result = await makeProvider().exec({ sandboxId: AGENT_ID, command: 'yes' });
      expect(result.success && result.response.result).toContain('[output truncated by the control plane]');
    });

    it('surfaces a server-side timeout as an infra failure', async () => {
      mockFetch(() =>
        Promise.resolve(
          jsonResponse({
            exit_code: 124,
            stdout: '',
            stderr: '',
            timed_out: true,
            truncated: false,
            duration_ms: 900_000,
          }),
        ),
      );
      const result = await makeProvider().exec({ sandboxId: AGENT_ID, command: 'sleep 999' });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toMatch(/timed out/);
      }
    });

    it('explains a 409 as an agent that has not synced instead of a bare status code', async () => {
      mockFetch(() => Promise.resolve(new Response('workspace has not synced yet', { status: 409 })));
      const result = await makeProvider().exec({ sandboxId: AGENT_ID, command: 'true' });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toMatch(/not ready/);
      }
    });

    it('returns an infra failure rather than throwing when the control plane is unreachable', async () => {
      mockFetch(() => Promise.reject(new Error('ECONNREFUSED')));
      const result = await makeProvider().exec({ sandboxId: AGENT_ID, command: 'true' });
      expect(result.success).toBe(false);
    });

    it('refuses a sandbox id belonging to a different agent instead of running against the wrong repo', async () => {
      const fetchMock = mockFetch(() => Promise.resolve(jsonResponse({})));
      await expect(makeProvider().exec({ sandboxId: 'someone-else', command: 'rm -rf .' })).rejects.toBeInstanceOf(
        SandboxNotAvailableError,
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('honors a per-call timeout override', async () => {
      const fetchMock = mockFetch(() =>
        Promise.resolve(
          jsonResponse({ exit_code: 0, stdout: '', stderr: '', timed_out: false, truncated: false, duration_ms: 1 }),
        ),
      );
      await makeProvider().exec({ sandboxId: AGENT_ID, command: 'true', timeoutSeconds: 600 });
      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(JSON.parse(init.body as string).timeout_seconds).toBe(600);
    });
  });

  describe('files', () => {
    it('downloads via the files endpoint and decodes base64', async () => {
      const fetchMock = mockFetch(() =>
        Promise.resolve(
          jsonResponse({ path: 'README.md', size: 5, content_base64: Buffer.from('hello').toString('base64') }),
        ),
      );
      const buffer = await makeProvider().downloadFile({ sandboxId: AGENT_ID, path: 'README.md' });
      expect(buffer.toString()).toBe('hello');
      expect(String(fetchMock.mock.calls[0]?.[0])).toContain('path=README.md');
    });

    it('maps a rejected path to file-not-found rather than a generic error', async () => {
      mockFetch(() => Promise.resolve(new Response('file not found: nope.txt', { status: 422 })));
      await expect(makeProvider().downloadFile({ sandboxId: AGENT_ID, path: 'nope.txt' })).rejects.toBeInstanceOf(
        SandboxFileNotFoundError,
      );
    });

    it('enforces the client download cap even when the control plane allowed the read', async () => {
      mockFetch(() => Promise.resolve(jsonResponse({ path: 'big.bin', size: 99_999, content_base64: '' })));
      await expect(makeProvider().downloadFile({ sandboxId: AGENT_ID, path: 'big.bin' })).rejects.toBeInstanceOf(
        SandboxFileTooLargeError,
      );
    });

    it('uploads content as base64 on the request body, never in a shell command', async () => {
      const fetchMock = mockFetch(() => Promise.resolve(jsonResponse({ path: 'a.txt', size: 4 })));
      await makeProvider().uploadFile({ sandboxId: AGENT_ID, remotePath: 'a.txt', content: Buffer.from('data') });
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(init.method).toBe('PUT');
      expect(url).toContain('/files');
      expect(JSON.parse(init.body as string)).toEqual({
        path: 'a.txt',
        content_base64: Buffer.from('data').toString('base64'),
      });
    });

    it('throws when an upload is refused', async () => {
      mockFetch(() => Promise.resolve(new Response('path may not traverse outside the workspace', { status: 422 })));
      await expect(
        makeProvider().uploadFile({ sandboxId: AGENT_ID, remotePath: '../x', content: Buffer.from('x') }),
      ).rejects.toThrow(/422/);
    });
  });

  describe('layout', () => {
    it('keeps every harness path relative and under one directory, so the user git status stays clean', () => {
      const provider = makeProvider();
      const paths = [
        provider.getToolResultDumpDir(),
        provider.getGitCredentialsPath(),
        provider.getFileUploadsDir(),
        provider.getSkillsDir(),
        provider.getGitDownloaderPath(),
      ];
      for (const path of paths) {
        expect(path.startsWith('/')).toBe(false);
        expect(path.startsWith('.ownstack-agent/')).toBe(true);
      }
    });

    it('tells the agent the workspace is persistent, because it is', () => {
      expect(makeProvider().getAdditionalInstructions()).toMatch(/persist across sessions/);
    });

    it('refuses Code Mode rather than pretending to support it', () => {
      expect(() => makeProvider().createCodeModeTransport()).toThrow(/not supported/);
    });
  });
});
