import { chromium } from "playwright";
import { supabase } from "./supabase";
import { analisarCertidaoBuffer } from "./pdf_analyzer";
import { obterCertificadoPrincipal } from "./certs";
import fs from "fs";
import path from "path";
import { spawn } from "child_process";

export async function processarFederal(cnpj: string, perfilCert?: string): Promise<{
  status: string;
  resultado: string;
  pdf_url?: string;
  mensagem_erro?: string;
}> {
  console.log(`[FEDERAL] Iniciando processamento para o CNPJ: ${cnpj} (100% sem assinaturas pagas)`);

  const cleanCnpj = cnpj.replace(/[^\d]/g, "");

  // 1. Garantir que o Chrome em Modo Conectado (porta 9222) está disponível
  let cdpRes = await fetch("http://127.0.0.1:9222/json/version").catch(() => null);

  if (!cdpRes || !cdpRes.ok) {
    console.log(`[FEDERAL] Chrome não detectado na porta 9222.`);
    return {
      status: "erro",
      resultado: "CHROME DESCONECTADO",
      mensagem_erro: "Google Chrome não detectado na porta 9222. Abra o atalho 'Iniciar Chrome CND' na sua Área de Trabalho e tente novamente."
    };
  }

  if (cdpRes && cdpRes.ok) {
    console.log(`[FEDERAL] Conectando ao Chrome via CDP na porta 9222...`);
    const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
    const contexts = browser.contexts();
    const context = contexts[0] || browser;
    const page = await context.newPage();

    let pdfBufferFromApi: Buffer | null = null;
    let apiStatusEmissao: string | null = null;
    let apiMensagemTexto: string | null = null;

    // Helper para buscar certidão válida emitida nos últimos 180 dias (na tabela ou direto no Storage caso o banco tenha sido limpo)
    async function obterCertidaoValidaDoAcervo() {
      const centoEOitentaDiasAtras = new Date();
      centoEOitentaDiasAtras.setDate(centoEOitentaDiasAtras.getDate() - 180);

      const { data: prev } = await supabase
        .from('lote_itens')
        .select('id, resultado, pdf_url, created_at, lotes!inner(portal), empresas!inner(cnpj)')
        .or(`cnpj.eq.${cnpj},cnpj.eq.${cleanCnpj}`, { foreignTable: 'empresas' })
        .eq('lotes.portal', 'FEDERAL')
        .eq('status', 'sucesso')
        .not('pdf_url', 'is', null)
        .gte('created_at', centoEOitentaDiasAtras.toISOString())
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (prev && prev.pdf_url) return prev;

      try {
        const { data: files } = await supabase.storage
          .from("certidoes")
          .list("", { search: `cnd_federal_${cleanCnpj}_`, limit: 10 });

        if (files && files.length > 0) {
          const sorted = files.sort((a, b) => b.name.localeCompare(a.name));
          const latestFile = sorted[0];
          const tsMatch = latestFile.name.match(/_(\d+)\.pdf$/);
          const fileTs = tsMatch ? parseInt(tsMatch[1], 10) : Date.now();
          if (fileTs >= centoEOitentaDiasAtras.getTime()) {
            const { data: pubData } = supabase.storage.from("certidoes").getPublicUrl(latestFile.name);
            let resultadoClassificado = "NEGATIVA";
            try {
              const resp = await fetch(pubData.publicUrl);
              if (resp.ok) {
                const buf = Buffer.from(await resp.arrayBuffer());
                const analise = await analisarCertidaoBuffer(buf, "FEDERAL");
                if (analise?.resultado) resultadoClassificado = analise.resultado;
              }
            } catch {}
            return {
              resultado: resultadoClassificado,
              pdf_url: pubData.publicUrl
            };
          }
        }
      } catch {}

      return null;
    }

    // Monitora respostas JSON da API oficial da Receita Federal
    page.on("response", async (res) => {
      const url = res.url();
      if (url.includes("api/Emissao") || url.includes("verificar")) {
        try {
          const body = await res.json();
          if (body.statusEmissao) {
            apiStatusEmissao = body.statusEmissao;
          }
          const msg = typeof body.mensagem === "string"
            ? body.mensagem
            : (body.mensagem?.texto || (Array.isArray(body.mensagens) ? body.mensagens.join(" ") : null));
          if (msg) {
            apiMensagemTexto = msg;
          }
          if (body.pdf && typeof body.pdf === "string") {
            pdfBufferFromApi = Buffer.from(body.pdf, "base64");
            console.log(`[FEDERAL API] PDF recebido em Base64 (${pdfBufferFromApi.length} bytes)!`);
          }
        } catch (e) {}
      }
    });

    try {
      console.log(`[FEDERAL] Acessando portal oficial da Receita Federal...`);
      await page.goto("https://servicos.receitafederal.gov.br/servico/certidoes/#/home/cnpj", {
        waitUntil: "domcontentloaded",
        timeout: 25000
      });
      await page.waitForTimeout(1200);

      // 1. Consulta direta na API oficial de Emissão da Receita Federal (com polling automático de EmProcessamento)
      console.log(`[FEDERAL] Solicitando emissão oficial via API da Receita Federal para CNPJ ${cleanCnpj}...`);
      let directApiResult: any = null;
      for (let attempt = 0; attempt < 5; attempt++) {
        directApiResult = await page.evaluate(async (ni) => {
          try {
            const r = await fetch("https://servicos.receitafederal.gov.br/servico/certidoes/api/Emissao", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              credentials: "include",
              body: JSON.stringify({
                ni,
                tipoContribuinte: "PJ",
                tipoContribuinteEnum: "CNPJ",
                identificadorAfericao: null
              })
            });
            const data = await r.json().catch(() => null);
            return { httpStatus: r.status, data };
          } catch (err: any) {
            return { httpStatus: 0, error: err?.message };
          }
        }, cleanCnpj);

        const st = directApiResult?.data?.statusEmissao;
        if (st === "EmProcessamento") {
          console.log(`[FEDERAL] Receita Federal processando pedido para ${cleanCnpj} (tentativa ${attempt + 1}/5)...`);
          await page.waitForTimeout(4500);
          continue;
        }
        break;
      }

      if (directApiResult?.data) {
        const d = directApiResult.data;
        if (d.statusEmissao) apiStatusEmissao = d.statusEmissao;
        const msg = typeof d.mensagem === "string"
          ? d.mensagem
          : (d.mensagem?.texto || (Array.isArray(d.mensagens) ? d.mensagens.join(" ") : null));
        if (msg) apiMensagemTexto = msg.replace(/<[^>]+>/g, " ").trim();

        if (d.pdf && typeof d.pdf === "string" && d.pdf.length > 100) {
          pdfBufferFromApi = Buffer.from(d.pdf, "base64");
          console.log(`[FEDERAL API] PDF oficial recebido em Base64 (${pdfBufferFromApi.length} bytes)!`);
        }

        if (!pdfBufferFromApi && (d.statusEmissao === "SemDireitoCertidao" || d.statusEmissao === "SituacaoCadastralImpeditiva" || (apiMensagemTexto && apiMensagemTexto.toUpperCase().includes("INSUFICIENTE")))) {
          return {
            status: "alerta",
            resultado: "PENDÊNCIA FISCAL / CADASTRAL",
            mensagem_erro: apiMensagemTexto || "As informações disponíveis na Receita Federal/PGFN são insuficientes para emitir a certidão pela Internet."
          };
        }
      }

      // Se a API direta já devolveu o PDF oficial, faz upload imediato sem precisar clicar no formulário
      if (pdfBufferFromApi && pdfBufferFromApi.length > 100) {
        console.log(`[FEDERAL] Upload do PDF para Supabase Storage...`);
        const fileName = `cnd_federal_${cleanCnpj}_${Date.now()}.pdf`;

        const { error: uploadError } = await supabase.storage
          .from("certidoes")
          .upload(fileName, pdfBufferFromApi, { contentType: "application/pdf" });

        if (uploadError) throw uploadError;
        const { data: publicUrlData } = supabase.storage.from("certidoes").getPublicUrl(fileName);

        const analise = await analisarCertidaoBuffer(pdfBufferFromApi, "FEDERAL");

        return {
          status: "sucesso",
          resultado: analise.resultado,
          pdf_url: publicUrlData.publicUrl,
          mensagem_erro: analise.detalhes || undefined
        };
      }

      // Se já existir certidão ativa válida no acervo (< 180 dias), reaproveita imediatamente
      const cachedSuccess = await obterCertidaoValidaDoAcervo();
      if (cachedSuccess && cachedSuccess.pdf_url) {
        console.log(`[FEDERAL] Certidão ativa válida identificada no acervo: ${cachedSuccess.pdf_url}`);
        return {
          status: "sucesso",
          resultado: cachedSuccess.resultado || "NEGATIVA",
          pdf_url: cachedSuccess.pdf_url,
          mensagem_erro: "Certidão válida já emitida e ativa na Receita Federal."
        };
      }

      // Se a API retornou erro 500 (ex: MEI/contribuinte com impedimento de emissão online na RFB)
      if (directApiResult?.httpStatus === 500) {
        return {
          status: "alerta",
          resultado: "PENDÊNCIA FISCAL / CADASTRAL",
          mensagem_erro: apiMensagemTexto || `As informações disponíveis na Receita Federal sobre o contribuinte ${cnpj} são insuficientes para emitir a certidão pela Internet.`
        };
      }

      // Aguarda o campo de CNPJ carregar (fallback UI)
      await page.waitForSelector("input[name='niContribuinte']", { timeout: 15000 }).catch(() => null);

      // Aceita cookies se visível
      const aceitarBtn = page.locator("button:has-text('Aceitar')");
      if ((await aceitarBtn.count()) > 0 && (await aceitarBtn.isVisible())) {
        await aceitarBtn.click().catch(() => null);
        await page.waitForTimeout(300);
      }

      // Preenche CNPJ
      const input = page.locator("input[name='niContribuinte']");
      await input.click();
      await input.pressSequentially(cleanCnpj, { delay: 30 });
      await page.waitForTimeout(600);

      // Prepara listener de download caso o navegador acione download direto de arquivo
      const downloadPromise = page.waitForEvent("download", { timeout: 25000 }).catch(() => null);

      console.log(`[FEDERAL] Clicando em Emitir Certidão para CNPJ ${cleanCnpj}...`);
      await page.locator("button:has-text('Emitir Certidão')").first().click();
      await page.waitForTimeout(3000);

      // 1. Verifica se apareceu modal de "Certidão Válida Encontrada"
      const modalText = await page.locator(".modal, [role='dialog'], .dialog, .ui-dialog").innerText().catch(() => "");
      const isCertidaoValidaEncontrada = modalText.includes("Certidão Válida Encontrada") || modalText.includes("Já existe uma certidão válida");

      if (isCertidaoValidaEncontrada) {
        console.log(`[FEDERAL] Portal da Receita Federal confirmou: Já existe uma certidão válida ativa para o CNPJ ${cleanCnpj}.`);
        const previousSuccess = await obterCertidaoValidaDoAcervo();
        if (previousSuccess && previousSuccess.pdf_url) {
          console.log(`[FEDERAL] Certidão ativa reaproveitada com sucesso do acervo: ${previousSuccess.pdf_url}`);
          return {
            status: "sucesso",
            resultado: previousSuccess.resultado || "NEGATIVA",
            pdf_url: previousSuccess.pdf_url,
            mensagem_erro: "Certidão válida já emitida e ativa na Receita Federal."
          };
        }
      }

      // 2. Aguarda processamento ou download (até 15 segundos)
      for (let i = 0; i < 8; i++) {
        if (pdfBufferFromApi) break;
        await page.waitForTimeout(1500);

        const btnDownload = page.locator("button:has-text('Emitir 2ª Via'), button:has-text('Visualizar'), a[download]").first();
        if ((await btnDownload.count()) > 0 && (await btnDownload.isVisible())) {
          console.log(`[FEDERAL] Botão de download localizado. Clicando...`);
          await btnDownload.click().catch(() => null);
          break;
        }
      }

      const download = await downloadPromise;
      let finalBuffer: Buffer | null = pdfBufferFromApi;

      if (!finalBuffer && download) {
        const tempPath = await download.path();
        finalBuffer = fs.readFileSync(tempPath);
      }

      // Se obtivemos o PDF oficial emitido
      if (finalBuffer && finalBuffer.length > 100) {
        console.log(`[FEDERAL] Upload do PDF para Supabase Storage...`);
        const fileName = `cnd_federal_${cleanCnpj}_${Date.now()}.pdf`;

        const { error: uploadError } = await supabase.storage
          .from("certidoes")
          .upload(fileName, finalBuffer, { contentType: "application/pdf" });

        if (uploadError) throw uploadError;
        const { data: publicUrlData } = supabase.storage.from("certidoes").getPublicUrl(fileName);

        const analise = await analisarCertidaoBuffer(finalBuffer, "FEDERAL");

        return {
          status: "sucesso",
          resultado: analise.resultado,
          pdf_url: publicUrlData.publicUrl,
          mensagem_erro: analise.detalhes || undefined
        };
      }

      // Se não gerou PDF imediato, analisa o status e textos da Receita Federal
      const bodyText = (await page.innerText("body").catch(() => "")).toUpperCase();
      const alertText = (await page.locator(".toast, .alert, .snackbar, .notification, .msg-erro, .text-danger, .p-toast").innerText().catch(() => "")).toUpperCase();
      const fullText = (bodyText + " " + alertText + " " + (apiMensagemTexto || "")).toUpperCase();

      // Se for instabilidade ou bloqueio de duplicidade 105/106, verifica se já existe certidão válida recente
      if (fullText.includes("106") || fullText.includes("105") || fullText.includes("CERTIDÃO VÁLIDA") || fullText.includes("JÁ EXISTE")) {
        const previousSuccess = await obterCertidaoValidaDoAcervo();
        if (previousSuccess && previousSuccess.pdf_url) {
          console.log(`[FEDERAL] Certidão ativa reaproveitada após bloqueio de reemissão: ${previousSuccess.pdf_url}`);
          return {
            status: "sucesso",
            resultado: previousSuccess.resultado || "NEGATIVA",
            pdf_url: previousSuccess.pdf_url,
            mensagem_erro: "Certidão válida já emitida e ativa na Receita Federal."
          };
        }
      }

      if (fullText.includes("ESTAMOS ANALISANDO SEU PEDIDO") || apiStatusEmissao === "EmProcessamento") {
        return {
          status: "sucesso",
          resultado: "EM ANÁLISE NA RFB",
          mensagem_erro: "Pedido acolhido pela Receita Federal. O sistema da RFB está processando a certidão em segundo plano."
        };
      }

      if (fullText.includes("INSUFICIENTE") || fullText.includes("INSUFICIENTES")) {
        return {
          status: "alerta",
          resultado: "PENDÊNCIA FISCAL / CADASTRAL",
          mensagem_erro: apiMensagemTexto || "As informações na Receita Federal/PGFN são insuficientes para emissão online (necessário regularizar pendências no e-CAC)."
        };
      }

      if (fullText.includes("PENDÊNCIAS") || fullText.includes("DÉBITO") || fullText.includes("POSITIVA")) {
        return {
          status: "sucesso",
          resultado: "POSITIVA",
          mensagem_erro: "Contribuinte possui débitos ou pendências na Receita Federal / PGFN."
        };
      }

      if (fullText.includes("NÃO EXISTE CERTIDÃO") || fullText.includes("CERTIDAONAOENCONTRADA")) {
        return {
          status: "erro",
          resultado: "SEM CERTIDÃO",
          mensagem_erro: "Não foi localizada certidão no histórico da Receita Federal."
        };
      }

      // Fallback: se não houve PDF novo gerado mas o contribuinte já tem CND válida e ativa no acervo (emitida < 180 dias)
      const existingSuccess = await obterCertidaoValidaDoAcervo();
      if (existingSuccess && existingSuccess.pdf_url) {
        console.log(`[FEDERAL] Certidão ativa válida identificada no acervo: ${existingSuccess.pdf_url}`);
        return {
          status: "sucesso",
          resultado: existingSuccess.resultado || "NEGATIVA",
          pdf_url: existingSuccess.pdf_url,
          mensagem_erro: "Certidão válida ativa reaproveitada do acervo (Receita Federal dispensa nova emissão)."
        };
      }

      return {
        status: "erro",
        resultado: "FALHA NA EMISSÃO",
        mensagem_erro: apiMensagemTexto || "Não foi possível emitir a certidão no portal da Receita Federal."
      };
    } finally {
      await page.close().catch(() => null);
    }
  }

  return {
    status: "erro",
    resultado: "CHROME DESCONECTADO",
    mensagem_erro: "Não foi possível conectar ao Google Chrome. Execute iniciar-chrome-cnd.bat."
  };
}
