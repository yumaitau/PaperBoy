/**
 * A request as routes get it on Workers: the framework's wrapper, which reads
 * like a request but cannot be copied whole with `new Request(request)`.
 */
export function frameworkRequest(request: Request): Request {
  return new Proxy(request, {
    get(target, name) {
      const value = Reflect.get(target, name, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
