// 只把 wechat-channel 替换成本地假实现，其余 import 保持真实生产代码。
export async function resolve(specifier, context, nextResolve) {
  if (specifier === "wechat-channel") {
    return {
      url: new URL("./mock-wechat.mjs", import.meta.url).href,
      shortCircuit: true,
    };
  }
  return nextResolve(specifier, context);
}
