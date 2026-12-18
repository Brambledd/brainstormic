import type { ServerResponse } from 'node:http';
import { GitService, GitServiceError, type GitLayer } from '../core/git/index.js';

export interface GitHttpContext {
  readonly method: string;
  readonly pathname: string;
  readonly searchParams: URLSearchParams;
  readonly view: string;
  readonly sessionId: string;
  readonly epoch?: number;
  readonly readBody: () => Promise<Record<string, unknown>>;
  readonly reviewer?: { id: string; name: string };
  readonly refine?: (id: string, patch: string) => Promise<string>;
  readonly checkRoom: () => void;
  readonly setPanelVisible: (view: string, visible: boolean) => void;
  readonly sendJson: (res: ServerResponse, status: number, body: unknown) => void;
}

function isLayer(val: unknown): val is GitLayer {
  return val === 'staged' || val === 'unstaged';
}

function requireViewAndSession(view: string, sessionId: string): void {
  if (!view.trim() || !sessionId.trim()) {
    throw new GitServiceError(400, 'MISSING_SCOPE_HEADERS', 'Git 操作需要提供 X-Brainstorm-View 与 X-Brainstorm-Session 请求头。');
  }
}

export async function handleGitRoute(git: GitService, ctx: GitHttpContext, res: ServerResponse): Promise<boolean> {
  const { method, pathname, searchParams, view, sessionId, epoch = 0, readBody, checkRoom, setPanelVisible, sendJson } = ctx;
  if (!pathname.startsWith('/api/git')) return false;

  try {
    if (method === 'GET' && pathname === '/api/git/status') {
      const force = searchParams.get('refresh') === '1';
      const status = await git.getStatus(force);
      sendJson(res, 200, status);
      return true;
    }

    if (method === 'POST' && pathname === '/api/git/presence') {
      const body = await readBody();
      if (typeof body.visible !== 'boolean') {
        throw new GitServiceError(400, 'INVALID_PARAMS', 'visible 必须是布尔值。');
      }
      if (view) setPanelVisible(view, body.visible);
      sendJson(res, 200, { ok: true });
      return true;
    }

    if (method === 'POST' && pathname === '/api/git/diff') {
      const body = await readBody();
      const fileId = typeof body.fileId === 'string' ? body.fileId.trim() : '';
      const revision = typeof body.revision === 'string' ? body.revision.trim() : '';
      const planId = typeof body.planId === 'string' && body.planId.trim() ? body.planId.trim() : undefined;
      if (!fileId || !isLayer(body.layer) || (!planId && !revision)) {
        throw new GitServiceError(400, 'INVALID_PARAMS', '缺少有效的 fileId、layer 或 revision 参数。');
      }
      const diff = await git.getDiff({
        fileId,
        layer: body.layer,
        revision,
        ...(planId ? { planId } : {}),
        view,
        sessionId,
        epoch,
      });
      sendJson(res, 200, diff);
      return true;
    }

    if (method === 'POST' && (pathname === '/api/git/stage' || pathname === '/api/git/unstage')) {
      requireViewAndSession(view, sessionId);
      const body = await readBody();
      checkRoom();
      const fileToken = typeof body.fileToken === 'string' ? body.fileToken.trim() : '';
      const requestId = typeof body.requestId === 'string' ? body.requestId.trim() : '';
      if (!fileToken || !requestId || requestId.length > 128) {
        throw new GitServiceError(400, 'INVALID_PARAMS', '缺少有效的 fileToken 或 requestId。');
      }
      const action = pathname === '/api/git/stage' ? 'stage' : 'unstage';
      const result = await git.mutateStage({ action, fileToken, requestId, view, sessionId, epoch });
      sendJson(res, 200, result);
      return true;
    }

    if (method === 'POST' && pathname === '/api/git/stage-batch') {
      requireViewAndSession(view, sessionId);
      const body = await readBody();
      checkRoom();
      const action = body.action === 'stage' || body.action === 'unstage' ? body.action : null;
      const revision = typeof body.revision === 'string' ? body.revision.trim() : '';
      const requestId = typeof body.requestId === 'string' ? body.requestId.trim() : '';
      const all = Boolean(body.all);
      const fileIds = Array.isArray(body.fileIds)
        ? body.fileIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
        : undefined;
      if (!action || !revision || !requestId || requestId.length > 128 || (!all && (!fileIds || fileIds.length === 0))) {
        throw new GitServiceError(400, 'INVALID_PARAMS', '缺少有效的 action、revision、requestId 或目标文件。');
      }
      const result = await git.mutateStageBatch({
        action,
        ...(fileIds ? { fileIds } : {}),
        all,
        revision,
        requestId,
        view,
        sessionId,
      });
      sendJson(res, 200, result);
      return true;
    }

    if (method === 'POST' && pathname === '/api/git/prepare-commit') {
      requireViewAndSession(view, sessionId);
      const body = await readBody();
      checkRoom();
      const revision = typeof body.revision === 'string' ? body.revision.trim() : '';
      if (!revision) {
        throw new GitServiceError(400, 'INVALID_PARAMS', '缺少当前仓库状态 revision。');
      }
      const plan = await git.prepareCommit({ revision, view, sessionId, epoch });
      sendJson(res, 200, { ...plan, reviewer: ctx.reviewer });
      return true;
    }

    if (method === 'POST' && pathname === '/api/git/refine-commit') {
      requireViewAndSession(view, sessionId);
      const body = await readBody();
      checkRoom();
      if (!ctx.refine || !ctx.reviewer || ctx.reviewer.id !== body.agentId || typeof body.planId !== 'string') {
        throw new GitServiceError(400, 'NO_REVIEWER', '需要可只读运行的模型');
      }
      const { patch, check } = await git.refinementDiff({ planId: body.planId, view, sessionId, epoch });
      checkRoom();
      const message = await ctx.refine(ctx.reviewer.id, patch).catch(() => {
        throw new GitServiceError(502, 'REFINE_FAILED', 'AI 精炼失败或模型忙碌，原草稿已保留');
      });
      checkRoom();
      await check();
      sendJson(res, 200, { message });
      return true;
    }

    if (method === 'POST' && pathname === '/api/git/commit') {
      requireViewAndSession(view, sessionId);
      const body = await readBody();
      checkRoom();
      const planId = typeof body.planId === 'string' ? body.planId.trim() : '';
      const requestId = typeof body.requestId === 'string' ? body.requestId.trim() : '';
      const message = typeof body.message === 'string' ? body.message : '';
      if (!planId || !requestId || requestId.length > 128) {
        throw new GitServiceError(400, 'INVALID_PARAMS', '缺少有效的 planId 或 requestId。');
      }
      const result = await git.commit({ planId, message, requestId, view, sessionId, epoch });
      sendJson(res, 200, result);
      return true;
    }

    if (method === 'POST' && ['/api/git/fetch','/api/git/incoming-diff','/api/git/pull'].includes(pathname)) {
      requireViewAndSession(view, sessionId);
      const body = await readBody();
      checkRoom();
      const data = pathname === '/api/git/fetch' ? await git.remoteStatus(body.force === true)
        : pathname === '/api/git/incoming-diff' ? await git.incomingDiff(String(body.oid || ''))
        : await git.pull(body, checkRoom);
      sendJson(res, 200, data);
      return true;
    }

    if (method === 'POST' && pathname === '/api/git/prepare-push') {
      requireViewAndSession(view, sessionId);
      const body = await readBody();
      checkRoom();
      const revision = typeof body.revision === 'string' ? body.revision.trim() : '';
      if (!revision) {
        throw new GitServiceError(400, 'INVALID_PARAMS', '缺少当前仓库状态 revision。');
      }
      const plan = await git.preparePush({ remote: typeof body.remote === "string" ? body.remote : undefined, revision, view, sessionId, epoch });
      sendJson(res, 200, plan);
      return true;
    }

    if (method === 'POST' && pathname === '/api/git/push') {
      requireViewAndSession(view, sessionId);
      const body = await readBody();
      checkRoom();
      const planId = typeof body.planId === 'string' ? body.planId.trim() : '';
      const requestId = typeof body.requestId === 'string' ? body.requestId.trim() : '';
      if (!planId || !requestId || requestId.length > 128) {
        throw new GitServiceError(400, 'INVALID_PARAMS', '缺少有效的 planId 或 requestId。');
      }
      const result = await git.push({ planId, requestId, view, sessionId, epoch, checkRoom });
      sendJson(res, 200, result);
      return true;
    }

    const opMatch = method === 'GET' ? /^\/api\/git\/operations\/([^/]+)$/.exec(pathname) : null;
    if (opMatch?.[1]) {
      requireViewAndSession(view, sessionId);
      const op = git.getOperation(decodeURIComponent(opMatch[1]), view, sessionId);
      if (!op) {
        sendJson(res, 404, { error: '未找到对应的 Git 操作记录', code: 'OPERATION_NOT_FOUND' });
        return true;
      }
      sendJson(res, 200, {
        requestId: op.requestId,
        op: op.op,
        status: op.status,
        ...(op.result !== undefined ? { result: op.result } : {}),
        ...(op.error ? { error: op.error } : {}),
        ...(op.code ? { code: op.code } : {}),
        startedAt: op.startedAt,
        ...(op.finishedAt ? { finishedAt: op.finishedAt } : {}),
      });
      return true;
    }

    sendJson(res, 404, { error: '未知的 Git 接口', code: 'NOT_FOUND' });
    return true;
  } catch (err) {
    if (err instanceof GitServiceError) {
      sendJson(res, err.status, {
        error: err.message,
        code: err.code,
        ...(err.details ?? {}),
      });
      return true;
    }
    throw err;
  }
}
