import { Browser, BrowserContext, Page } from "playwright";

/**
 * Abre uma nova aba em segundo plano no Chrome conectado via CDP,
 * evitando restaurar ou trazer a janela minimizada para a frente da tela.
 */
export async function criarAbaEmSegundoPlano(browser: Browser, context: BrowserContext): Promise<Page> {
  try {
    const bcdp = await browser.newBrowserCDPSession();
    const { targetId } = await bcdp.send("Target.createTarget", {
      url: "about:blank",
      background: true,
    });
    await bcdp.detach().catch(() => null);

    for (let i = 0; i < 15; i++) {
      const pages = context.pages();
      for (let idx = pages.length - 1; idx >= 0; idx--) {
        const p = pages[idx];
        try {
          const pcdp = await context.newCDPSession(p);
          const info: any = await pcdp.send("Target.getTargetInfo");
          await pcdp.detach().catch(() => null);
          if (info?.targetInfo?.targetId === targetId) {
            return p;
          }
        } catch {
          // Ignora abas em transição
        }
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  } catch {
    // Fallback seguro caso a sessão CDP não suporte background target
  }
  return await context.newPage();
}
