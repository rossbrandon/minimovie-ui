import { AsyncLocalStorage } from 'node:async_hooks';

interface RequestContext {
  cfRay: string | undefined;
}

const requestContext = new AsyncLocalStorage<RequestContext>();

export { requestContext };
