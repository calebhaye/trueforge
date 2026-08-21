import { context } from '@opentelemetry/api';
import { suppressTracing } from '@opentelemetry/core';
import dedent from 'dedent';
import type { Logger } from 'winston';
import { extractErrorLogFields } from '../../util/errorLogFields';
import type { CodeModeTransport } from '../codeMode/CodeModeTransport';
import { SandboxFileNotFoundError, SandboxFileTooLargeError, SandboxNotAvailableError } from '../SandboxErrors';
import { type ExecResult, type SandboxBuild, type SandboxExecParams, type SandboxProvider } from './Provider';

const DEFAULT_TIMEOUT_SECONDS = 120;
// Buffer for network latency on top of the control plane's own timeout, so the
// client abort never fires first and turns a real result into an AbortError.
const CLIENT_TIMEOUT_BUFFER_SECONDS = 15;

/**
 * Everything the harness writes lives under one directory instead of scattered
 * at the workspace root. The OwnStack workspace is a real git checkout of the
 * user's repository, so `uploads/`, `skills/`, and `tool-results/` at the root
 * would show up as untracked files in the user's own `git status`. One
 * directory is one `.gitignore` line.
 */
const HARNESS_DIR = '.ownstack-agent';

/** Shape returned by POST /api/agents/:id/exec. */
interface OwnStackExecResponse {
  exit_code: number;
  stdout: string;
  stderr: string;
  timed_out: boolean;
  truncated: boolean;
  duration_ms: number;
}

interface OwnStackFileResponse {
  path: string;
  size: number;
  content_base64: string;
}

export interface OwnStackSandboxProviderOptions {
  /** Control plane base URL, e.g. https://api.ownstack.org */
  controlPlaneUrl: string;
  /** OwnStack API token. Scoped to the account that owns the agent. */
  apiToken: string;
  /**
   * The agent whose workspace backs this sandbox. OwnStack agents are long-lived
   * and bound to a codebase, so the workspace is provisioned out of band (via
   * `ownstack agent create`) rather than created per session.
   */
  agentId: string;
  defaultExecTimeoutMs?: number | undefined;
  fileMaxBytesForDownload: number;
  logger: Logger;
}

/**
 * Runs sandbox work inside an OwnStack Agent workspace on the user's own stack.
 *
 * How this differs from the ephemeral providers, and why:
 *
 *   - **The sandbox is not created here.** An OwnStack agent is a durable
 *     workspace tied to a repository and a stack, provisioned by the control
 *     plane and surviving across sessions. `createSandbox()` therefore returns
 *     the configured agent rather than allocating anything. Session isolation is
 *     the caller's concern; the value on offer is a warm checkout with history,
 *     not a clean room.
 *   - **There is no image to build.** The toolchain is installed on the stack
 *     when the agent is provisioned, so both build methods report ready.
 *   - **Paths are workspace-relative.** The control plane jails every path to
 *     the agent's working directory and rejects absolute paths and traversal,
 *     so this provider never sends one.
 *   - **No Code Mode.** That needs a NATS bridge into the sandbox, which the
 *     agent workspace does not run.
 *
 * The control plane holds the stack's SSH key; this provider only ever holds an
 * API token, so a compromised harness cannot reach the stack directly.
 */
export class OwnStackSandboxProvider implements SandboxProvider {
  readonly type = 'ownstack';
  private readonly baseUrl: string;
  private readonly apiToken: string;
  private readonly agentId: string;
  private readonly defaultExecTimeoutSeconds: number;
  private readonly fileMaxBytesForDownload: number;
  private readonly logger: Logger;

  constructor(options: OwnStackSandboxProviderOptions) {
    this.baseUrl = options.controlPlaneUrl.replace(/\/+$/, '');
    this.apiToken = options.apiToken;
    this.agentId = options.agentId;
    this.defaultExecTimeoutSeconds = Math.ceil((options.defaultExecTimeoutMs ?? DEFAULT_TIMEOUT_SECONDS * 1000) / 1000);
    this.fileMaxBytesForDownload = options.fileMaxBytesForDownload;
    this.logger = options.logger.child({ module: 'OwnStackSandboxProvider' });
  }

  // The workspace toolchain is installed at agent-provision time, so there is
  // no per-image build step for the harness to wait on.
  private static readonly readyBuild: SandboxBuild = {
    status: 'ready',
    reason: null,
    metadata: null,
  };

  buildImage(): Promise<SandboxBuild> {
    return Promise.resolve(OwnStackSandboxProvider.readyBuild);
  }

  getImageBuildStatus(): Promise<SandboxBuild> {
    return Promise.resolve(OwnStackSandboxProvider.readyBuild);
  }

  createSandbox(): Promise<{ sandboxId: string }> {
    return Promise.resolve({ sandboxId: this.agentId });
  }

  async exec(params: SandboxExecParams): Promise<ExecResult> {
    this.assertOwnAgent(params.sandboxId);
    const timeoutSeconds = params.timeoutSeconds ?? this.defaultExecTimeoutSeconds;

    return context.with(suppressTracing(context.active()), async (): Promise<ExecResult> => {
      const controller = new AbortController();
      const timer = setTimeout(
        () => {
          controller.abort();
        },
        (timeoutSeconds + CLIENT_TIMEOUT_BUFFER_SECONDS) * 1000,
      );
      try {
        const response = await fetch(this.agentUrl('exec'), {
          method: 'POST',
          headers: this.jsonHeaders(),
          body: JSON.stringify({
            command: params.command,
            cwd: params.cwd,
            env: params.env,
            timeout_seconds: timeoutSeconds,
          }),
          signal: controller.signal,
        });

        if (!response.ok) {
          return { success: false, error: await this.describeFailure(response) };
        }

        const result = (await response.json()) as OwnStackExecResponse;
        if (result.timed_out) {
          return { success: false, error: `Sandbox exec timed out after ${String(timeoutSeconds)}s` };
        }
        // stderr is appended rather than dropped: the interface carries one
        // output string, and a build that fails only on stderr is the common case.
        const output = [result.stdout, result.stderr].filter(part => part.length > 0).join('\n');
        return {
          success: true,
          response: {
            exitCode: result.exit_code,
            result: result.truncated ? `${output}\n[output truncated by the control plane]` : output,
          },
        };
      } catch (e: unknown) {
        if (e instanceof Error && e.name === 'AbortError') {
          this.logger.error(`Sandbox exec timed out after ${String(timeoutSeconds)}s`, extractErrorLogFields(e));
          return { success: false, error: `Sandbox exec timed out after ${String(timeoutSeconds)}s` };
        }
        this.logger.error('Sandbox exec failed', extractErrorLogFields(e));
        return { success: false, error: e instanceof Error ? e.message : 'Unknown error' };
      } finally {
        clearTimeout(timer);
      }
    });
  }

  async downloadFile(params: { sandboxId: string; path: string }): Promise<Buffer> {
    this.assertOwnAgent(params.sandboxId);
    const url = new URL(this.agentUrl('files'));
    url.searchParams.set('path', params.path);

    const response = await fetch(url, { headers: { Authorization: `Bearer ${this.apiToken}` } });
    if (response.status === 404 || response.status === 422) {
      throw new SandboxFileNotFoundError(params.path);
    }
    if (!response.ok) {
      throw new Error(`Failed to download file: ${await this.describeFailure(response)}`);
    }

    const body = (await response.json()) as OwnStackFileResponse;
    if (body.size > this.fileMaxBytesForDownload) {
      throw new SandboxFileTooLargeError(params.path, body.size, this.fileMaxBytesForDownload);
    }
    return Buffer.from(body.content_base64, 'base64');
  }

  async uploadFile(params: { sandboxId: string; remotePath: string; content: Buffer }): Promise<void> {
    this.assertOwnAgent(params.sandboxId);
    const response = await fetch(this.agentUrl('files'), {
      method: 'PUT',
      headers: this.jsonHeaders(),
      body: JSON.stringify({ path: params.remotePath, content_base64: params.content.toString('base64') }),
    });
    if (!response.ok) {
      throw new Error(`Failed to upload file: ${await this.describeFailure(response)}`);
    }
  }

  createCodeModeTransport(): CodeModeTransport {
    throw new Error('Code Mode is not supported by the OwnStack sandbox provider');
  }

  getAdditionalInstructions(): string {
    return dedent`
    SANDBOX RULES:
    - This workspace is a real git checkout on the user's own server, not a throwaway container.
      Files you create persist across sessions and show up in the user's git status.
    - Harness scratch space (uploads, skills, tool results) lives under ${HARNESS_DIR}/.
      Write scratch files there, not at the workspace root.
    - ALL file creation and writes MUST stay within the workspace directory. Paths outside it
      are rejected by the control plane, not silently redirected.
  `;
  }

  // Workspace-relative: the control plane resolves these against the agent's
  // working directory and refuses anything that would escape it.
  getToolResultDumpDir(): string {
    return `${HARNESS_DIR}/tool-results`;
  }

  getGitCredentialsPath(): string {
    return `${HARNESS_DIR}/.git-credentials`;
  }

  getFileUploadsDir(): string {
    return `${HARNESS_DIR}/uploads`;
  }

  getSkillsDir(): string {
    return `${HARNESS_DIR}/skills`;
  }

  getGitDownloaderPath(): string {
    return `${HARNESS_DIR}/git_downloader.py`;
  }

  private agentUrl(action: string): string {
    return `${this.baseUrl}/api/agents/${encodeURIComponent(this.agentId)}/${action}`;
  }

  private jsonHeaders(): Record<string, string> {
    return { Authorization: `Bearer ${this.apiToken}`, 'Content-Type': 'application/json' };
  }

  /**
   * A sandbox id that is not this provider's agent means carry-forward handed us
   * a session from another workspace. Failing loudly beats silently running the
   * command against the wrong repository.
   */
  private assertOwnAgent(sandboxId: string): void {
    if (sandboxId !== this.agentId) {
      throw new SandboxNotAvailableError(sandboxId);
    }
  }

  /** 409 from the control plane means the workspace exists but has not synced yet. */
  private async describeFailure(response: Response): Promise<string> {
    const text = await response.text();
    if (response.status === 409) {
      return `OwnStack agent is not ready: ${text}`;
    }
    return `OwnStack control plane returned ${String(response.status)}: ${text}`;
  }
}
