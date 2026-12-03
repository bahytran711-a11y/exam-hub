// ai-importer.js - Module AI bóc tách đề (Text + Ảnh + File PDF/TXT/JSON) sang JSON & tự cắt gắn ảnh vào câu hỏi
(function () {
  const GEMINI_KEY_STORAGE = "exam_hub_v4_gemini_key";
  const DEFAULT_MODEL = "gemini-2.5-flash";
  const PDFJS_CDN = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js";
  const PDFJS_WORKER_CDN = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";

  let aiSelectedImages = []; // { dataUrl, mimeType, base64, name, width, height }
  let aiAttachedFiles = [];  // { name, type, pagesCount, textContent }
  let pdfJsLoadingPromise = null;

  function getGeminiKey() {
    return (localStorage.getItem(GEMINI_KEY_STORAGE) || "").trim();
  }

  function saveGeminiKey(key) {
    localStorage.setItem(GEMINI_KEY_STORAGE, String(key || "").trim());
  }

  function ensurePdfJsLoaded() {
    if (window.pdfjsLib) {
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_CDN;
      return Promise.resolve(window.pdfjsLib);
    }
    if (pdfJsLoadingPromise) return pdfJsLoadingPromise;

    pdfJsLoadingPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = PDFJS_CDN;
      script.async = true;
      script.onload = () => {
        if (window.pdfjsLib) {
          window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_CDN;
          resolve(window.pdfjsLib);
        } else {
          reject(new Error("Không khởi tạo được thư viện đọc PDF."));
        }
      };
      script.onerror = () => reject(new Error("Không tải được thư viện đọc PDF (kiểm tra kết nối mạng)."));
      document.head.appendChild(script);
    });

    return pdfJsLoadingPromise;
  }

  function resizeCanvasToDataUrl(sourceCanvas, maxW = 1400, maxH = 1800, quality = 0.88) {
    const ratio = Math.min(1, maxW / sourceCanvas.width, maxH / sourceCanvas.height);
    const outW = Math.max(1, Math.round(sourceCanvas.width * ratio));
    const outH = Math.max(1, Math.round(sourceCanvas.height * ratio));

    const outCanvas = document.createElement("canvas");
    outCanvas.width = outW;
    outCanvas.height = outH;
    const ctx = outCanvas.getContext("2d");
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, outW, outH);
    ctx.drawImage(sourceCanvas, 0, 0, outW, outH);

    return {
      dataUrl: outCanvas.toDataURL("image/jpeg", quality),
      width: outW,
      height: outH
    };
  }

  async function renderPdfFileToAiImages(file, onProgress) {
    const pdfjsLib = await ensurePdfJsLoaded();
    const arrayBuffer = await file.arrayBuffer();
    const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
    const totalPages = pdf.numPages;
    const added = [];

    for (let pageNum = 1; pageNum <= totalPages; pageNum++) {
      if (typeof onProgress === "function") {
        onProgress(pageNum, totalPages, file.name);
      }
      const page = await pdf.getPage(pageNum);
      const viewport = page.getViewport({ scale: 1.6 });
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(viewport.width));
      canvas.height = Math.max(1, Math.round(viewport.height));
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#FFFFFF";
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      await page.render({ canvasContext: ctx, viewport }).promise;

      const compressed = resizeCanvasToDataUrl(canvas, 1400, 1800, 0.88);
      const match = compressed.dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
      if (match) {
        const item = {
          dataUrl: compressed.dataUrl,
          mimeType: match[1],
          base64: match[2],
          name: `${file.name} - Trang ${pageNum}`,
          width: compressed.width,
          height: compressed.height
        };
        aiSelectedImages.push(item);
        added.push(item);
      }
    }

    return added;
  }

  function cropImageByBox2d(sourceImgDataUrl, box2d, padRatio = 0.02) {
    return new Promise((resolve) => {
      if (!sourceImgDataUrl || !Array.isArray(box2d) || box2d.length !== 4) {
        resolve(null);
        return;
      }
      let [ymin, xmin, ymax, xmax] = box2d.map(Number);
      if ([ymin, xmin, ymax, xmax].some((v) => Number.isNaN(v))) {
        resolve(null);
        return;
      }

      // Normalize if model returned 0..1 instead of 0..1000
      if (Math.max(ymin, xmin, ymax, xmax) <= 1.0) {
        ymin *= 1000;
        xmin *= 1000;
        ymax *= 1000;
        xmax *= 1000;
      }

      const pad = padRatio * 1000;
      ymin = Math.max(0, Math.min(1000, ymin - pad));
      xmin = Math.max(0, Math.min(1000, xmin - pad));
      ymax = Math.max(0, Math.min(1000, ymax + pad));
      xmax = Math.max(0, Math.min(1000, xmax + pad));

      if (xmax <= xmin + 10 || ymax <= ymin + 10) {
        resolve(null);
        return;
      }

      const img = new Image();
      img.onload = () => {
        const sx = Math.max(0, Math.floor((xmin / 1000) * img.width));
        const sy = Math.max(0, Math.floor((ymin / 1000) * img.height));
        const sw = Math.min(img.width - sx, Math.max(1, Math.ceil(((xmax - xmin) / 1000) * img.width)));
        const sh = Math.min(img.height - sy, Math.max(1, Math.ceil(((ymax - ymin) / 1000) * img.height)));

        const cropCanvas = document.createElement("canvas");
        cropCanvas.width = sw;
        cropCanvas.height = sh;
        const ctx = cropCanvas.getContext("2d");
        ctx.fillStyle = "#FFFFFF";
        ctx.fillRect(0, 0, sw, sh);
        ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);

        resolve(cropCanvas.toDataURL("image/jpeg", 0.9));
      };
      img.onerror = () => resolve(null);
      img.src = sourceImgDataUrl;
    });
  }

  async function attachCroppedImagesToExamQuestions(parsedExam, sourceImages) {
    if (!parsedExam || !Array.isArray(parsedExam.bai_tap) || !Array.isArray(sourceImages) || !sourceImages.length) {
      return parsedExam;
    }

    for (const q of parsedExam.bai_tap) {
      if (!q || typeof q !== "object") continue;

      const crops = [];
      const rawCrop = q.visual_crop || q.crop || null;
      const cropList = Array.isArray(rawCrop) ? rawCrop : (rawCrop ? [rawCrop] : []);

      for (const c of cropList) {
        if (!c || typeof c !== "object") continue;
        let idx = -1;
        if (typeof c.source_index === "number") {
          idx = c.source_index;
        } else if (typeof c.page_index === "number") {
          idx = c.page_index;
        } else if (typeof c.image_index === "number") {
          idx = c.image_index;
        } else if (typeof c.image_ref === "string") {
          const m = c.image_ref.match(/(\d+)/);
          if (m) {
            const num = parseInt(m[1], 10);
            idx = sourceImages[num] ? num : (sourceImages[num - 1] ? num - 1 : -1);
          }
        }

        const box = c.box_2d || c.box || c.bbox || null;
        if (idx >= 0 && idx < sourceImages.length && Array.isArray(box) && box.length === 4) {
          const croppedUrl = await cropImageByBox2d(sourceImages[idx].dataUrl, box);
          if (croppedUrl) {
            crops.push(croppedUrl);
          }
        }
      }

      if (crops.length > 0) {
        const primaryImg = crops[0];
        q.image = primaryImg;
        q.img = primaryImg;
        q.hinh_anh = primaryImg;
        q.imageUrl = primaryImg;
        q.images = crops;
      }

      // Clean temporary helper fields so JSON stays neat
      delete q.visual_crop;
      delete q.crop;
    }

    return parsedExam;
  }

  function injectAIControls() {
    const dropdown = document.getElementById("headerDropdownMenu");
    if (dropdown && !document.getElementById("btnOpenAiImporter")) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "nav-btn primary-pill";
      btn.id = "btnOpenAiImporter";
      btn.setAttribute("role", "menuitem");
      btn.innerHTML = "<span>✨ AI Bóc tách đề</span>";
      btn.onclick = () => {
        dropdown.classList.remove("open");
        document.getElementById("btnHeaderMenuToggle")?.setAttribute("aria-expanded", "false");
        openAiImporterModal();
      };
      const pasteBtn = document.getElementById("btnPasteJson");
      if (pasteBtn && pasteBtn.nextSibling) {
        dropdown.insertBefore(btn, pasteBtn.nextSibling);
      } else {
        dropdown.appendChild(btn);
      }
    }

    const gistInput = document.getElementById("gistId");
    if (gistInput && !document.getElementById("geminiApiKeyInput")) {
      const wrapper = document.createElement("div");
      wrapper.style.marginBottom = "14px";
      wrapper.style.paddingTop = "10px";
      wrapper.style.borderTop = "1px dashed var(--border)";
      wrapper.innerHTML = `
        <label class="muted" style="display:block; margin-bottom:5px;">
          <b>Gemini API Key</b> <span style="font-size:0.78rem;">(Chỉ lưu trên trình duyệt này, không đẩy lên Gist):</span>
        </label>
        <div style="display:flex; gap:6px;">
          <input type="password" id="geminiApiKeyInput" placeholder="AIzaSy..." value="${getGeminiKey()}" />
          <button type="button" class="secondary" id="btnSaveGeminiKeyInline" style="white-space:nowrap;">Lưu Key</button>
        </div>
      `;
      gistInput.parentElement.insertAdjacentElement("afterend", wrapper);

      document.getElementById("btnSaveGeminiKeyInline").onclick = () => {
        const val = document.getElementById("geminiApiKeyInput").value;
        saveGeminiKey(val);
        if (typeof showToast === "function") showToast("Đã lưu Gemini API Key vào trình duyệt!");
      };
    }

    if (!document.getElementById("aiImporterModal")) {
      const modalBackdrop = document.createElement("div");
      modalBackdrop.className = "modal-backdrop";
      modalBackdrop.id = "aiImporterModal";
      modalBackdrop.innerHTML = `
        <div class="modal" style="max-width: 650px;">
          <div class="card-title">
            <span>✨ AI Bóc tách đề (File PDF / Ảnh / Text) → JSON</span>
            <button type="button" class="secondary" style="padding:4px 9px;" id="btnCloseAiModal">✕</button>
          </div>

          <div style="margin-bottom:10px;">
            <label class="muted" style="display:block; margin-bottom:4px;">
              <b>Gemini API Key:</b> <span style="font-size:0.76rem;">(Tự động lưu trên máy của bạn)</span>
            </label>
            <input type="password" id="aiModalKeyInput" placeholder="Dán mã AIzaSy... vào đây" value="${getGeminiKey()}" />
          </div>

          <div class="radio-group" style="margin-bottom:10px;">
            <label class="radio-option">
              <input type="radio" name="aiImportMode" value="new" checked />
              <span>Tạo đề / bài tập mới</span>
            </label>
            <label class="radio-option">
              <input type="radio" name="aiImportMode" value="append" />
              <span>Cộng dồn vào đề đã có</span>
            </label>
            <div id="aiAppendTargetWrap" style="display:none; padding-left:24px; margin-top:2px;">
              <select id="aiAppendTargetSelect"></select>
            </div>
          </div>

          <div style="display:grid; grid-template-columns: 1fr 1fr; gap:8px; margin-bottom:10px;">
            <div>
              <label class="muted" style="font-size:0.78rem; display:block; margin-bottom:3px;">Môn học (để trống AI tự đoán):</label>
              <select id="aiSubjectHint">
                <option value="">Tự động nhận diện</option>
                <option value="Toán">Toán</option>
                <option value="Lý">Lý</option>
                <option value="Anh">Anh</option>
              </select>
            </div>
            <div>
              <label class="muted" style="font-size:0.78rem; display:block; margin-bottom:3px;">Tên đề (tùy chọn):</label>
              <input type="text" id="aiTitleHint" placeholder="vd: Đề ôn Nhiệt học số 2" />
            </div>
          </div>

          <div style="margin-bottom:10px;">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:5px; flex-wrap:wrap; gap:6px;">
              <label class="muted"><b>1. Add file đề (PDF, TXT, MD, JSON hoặc nhiều ảnh):</b></label>
              <div style="display:flex; gap:6px; flex-wrap:wrap;">
                <label class="nav-btn primary-pill" style="margin:0; padding:5px 11px; font-size:0.78rem; border-radius:8px; cursor:pointer;">
                  <span>📄 Chọn file PDF / Văn bản</span>
                  <input type="file" id="aiDocFileInput" accept=".pdf,.txt,.md,.json,text/plain,application/pdf,application/json" multiple hidden />
                </label>
                <label class="secondary" style="padding:5px 10px; font-size:0.78rem; border-radius:8px; cursor:pointer; border:1px solid var(--border); background:var(--card-bg-2); color:var(--ink);">
                  <span>🖼️ Chọn ảnh</span>
                  <input type="file" id="aiImageFileInput" accept="image/*" multiple hidden />
                </label>
              </div>
            </div>
            <div id="aiPasteDropZone" tabindex="0" style="border:1.5px dashed var(--green-border); border-radius:10px; padding:10px; text-align:center; background:rgba(34,197,94,0.05); cursor:pointer;">
              <span class="muted" style="font-size:0.8rem;">Kéo thả file <b>.pdf</b>, <b>.txt</b>, <b>.json</b> hoặc ảnh vào đây — hoặc bấm vào rồi nhấn <span class="kbd-chip">Ctrl+V</span> để dán ảnh</span>
            </div>
            <div id="aiAttachedFilesList" style="display:flex; flex-direction:column; gap:6px; margin-top:8px;"></div>
            <div id="aiImagePreviewGrid" style="display:flex; flex-wrap:wrap; gap:8px; margin-top:8px;"></div>
          </div>

          <div style="margin-bottom:12px;">
            <label class="muted" style="display:block; margin-bottom:4px;"><b>2. Dán thêm nội dung đề / đáp án thô (tùy chọn):</b></label>
            <textarea id="aiRawTextInput" rows="4" placeholder="Dán thêm câu hỏi, đáp án, hoặc ghi chú nếu cần..."></textarea>
          </div>

          <div id="aiStatusBanner" class="muted" style="display:none; padding:9px 12px; border-radius:9px; background:var(--bg-elevated); border:1px solid var(--border); margin-bottom:10px;"></div>

          <div style="display:flex; justify-content:flex-end; gap:8px;">
            <button type="button" class="secondary" id="btnCancelAiModal">Đóng</button>
            <button type="button" id="btnRunAiParse">✨ Bóc tách & Nạp vào Web</button>
          </div>
        </div>
      `;
      document.body.appendChild(modalBackdrop);
      bindAiModalEvents();
    }
  }

  function openAiImporterModal() {
    document.getElementById("aiModalKeyInput").value = getGeminiKey();
    const targetSelect = document.getElementById("aiAppendTargetSelect");
    if (typeof state !== "undefined" && Array.isArray(state.exams)) {
      targetSelect.innerHTML = state.exams.map(ex =>
        `<option value="${ex.id}" ${ex.id === state.activeExamId ? "selected" : ""}>${ex.title} (${ex.bai_tap.length} câu)</option>`
      ).join("");
      const appendRadio = document.querySelector('input[name="aiImportMode"][value="append"]');
      if (appendRadio) appendRadio.disabled = state.exams.length === 0;
    }
    renderAiAttachedFiles();
    renderAiImagePreviews();
    document.getElementById("aiImporterModal").classList.add("open");
  }

  function closeAiImporterModal() {
    document.getElementById("aiImporterModal")?.classList.remove("open");
  }

  function setAiStatus(msg, isError = false) {
    const statusEl = document.getElementById("aiStatusBanner");
    if (!statusEl) return;
    if (!msg) {
      statusEl.style.display = "none";
      statusEl.textContent = "";
      return;
    }
    statusEl.style.display = "block";
    statusEl.style.color = isError ? "var(--danger)" : "var(--green-bright)";
    statusEl.textContent = msg;
  }

  async function addImageFilesToAiQueue(files) {
    for (const file of files) {
      if (!file || !file.type || !file.type.startsWith("image/")) continue;
      const rawDataUrl = await new Promise((res, rej) => {
        const r = new FileReader();
        r.onerror = () => rej(new Error("Không đọc được file ảnh."));
        r.onload = () => res(r.result);
        r.readAsDataURL(file);
      });

      const compressed = await new Promise((res) => {
        const img = new Image();
        img.onload = () => {
          const ratio = Math.min(1, 1400 / img.width, 1800 / img.height);
          const w = Math.max(1, Math.round(img.width * ratio));
          const h = Math.max(1, Math.round(img.height * ratio));
          const c = document.createElement("canvas");
          c.width = w;
          c.height = h;
          const ctx = c.getContext("2d");
          ctx.fillStyle = "#FFFFFF";
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          res({ dataUrl: c.toDataURL("image/jpeg", 0.88), width: w, height: h });
        };
        img.onerror = () => res({ dataUrl: rawDataUrl, width: 0, height: 0 });
        img.src = rawDataUrl;
      });

      const match = compressed.dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
      if (match) {
        aiSelectedImages.push({
          dataUrl: compressed.dataUrl,
          mimeType: match[1],
          base64: match[2],
          name: file.name || `anh-${aiSelectedImages.length + 1}.png`,
          width: compressed.width,
          height: compressed.height
        });
      }
    }
    renderAiImagePreviews();
  }

  async function handleIncomingFiles(fileList) {
    const files = Array.from(fileList || []).filter(Boolean);
    if (!files.length) return;

    const runBtn = document.getElementById("btnRunAiParse");
    if (runBtn) runBtn.disabled = true;

    try {
      for (const file of files) {
        const lowerName = (file.name || "").toLowerCase();
        const isPdf = file.type === "application/pdf" || lowerName.endsWith(".pdf");
        const isImage = file.type.startsWith("image/") || /\.(png|jpe?g|webp|gif|bmp)$/i.test(lowerName);

        if (isPdf) {
          setAiStatus(`⏳ Đang đọc file PDF "${file.name}" và chuyển các trang thành ảnh...`);
          const renderedPages = await renderPdfFileToAiImages(file, (cur, total, fname) => {
            setAiStatus(`⏳ Đang xử lý "${fname}" — trang ${cur}/${total}...`);
          });
          aiAttachedFiles.push({
            name: file.name,
            type: "PDF",
            pagesCount: renderedPages.length,
            textContent: ""
          });
          renderAiAttachedFiles();
          renderAiImagePreviews();
          setAiStatus(`✅ Đã tách xong ${renderedPages.length} trang từ "${file.name}". Sẵn sàng bóc tách!`);
        } else if (isImage) {
          await addImageFilesToAiQueue([file]);
        } else {
          const textContent = await file.text();
          aiAttachedFiles.push({
            name: file.name,
            type: lowerName.endsWith(".json") ? "JSON" : "TEXT",
            pagesCount: 0,
            textContent
          });
          renderAiAttachedFiles();
          if (typeof showToast === "function") showToast(`Đã đính kèm file "${file.name}"!`);
        }
      }
    } catch (err) {
      setAiStatus("❌ Lỗi xử lý file: " + (err.message || "Không đọc được file."), true);
    } finally {
      if (runBtn) runBtn.disabled = false;
    }
  }

  function renderAiAttachedFiles() {
    const box = document.getElementById("aiAttachedFilesList");
    if (!box) return;
    if (!aiAttachedFiles.length) {
      box.innerHTML = "";
      return;
    }
    box.innerHTML = aiAttachedFiles.map((f, idx) => {
      const meta = f.type === "PDF"
        ? `PDF • ${f.pagesCount} trang đã chuyển sang ảnh`
        : `${f.type} • ${f.textContent.length.toLocaleString()} ký tự`;
      return `
        <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; padding:7px 10px; border:1px solid var(--green-border); border-radius:9px; background:rgba(34,197,94,0.08);">
          <div style="min-width:0;">
            <div style="font-size:0.84rem; font-weight:700; color:var(--ink); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">📎 ${f.name}</div>
            <div class="muted" style="font-size:0.75rem;">${meta}</div>
          </div>
          <button type="button" class="danger-ghost" data-remove-ai-file="${idx}">Gỡ</button>
        </div>
      `;
    }).join("");

    box.querySelectorAll("[data-remove-ai-file]").forEach(btn => {
      btn.onclick = () => {
        const idx = parseInt(btn.getAttribute("data-remove-ai-file"), 10);
        const removed = aiAttachedFiles[idx];
        if (removed && removed.type === "PDF" && removed.pagesCount > 0) {
          aiSelectedImages = aiSelectedImages.filter(img => !img.name.startsWith(`${removed.name} - Trang `));
          renderAiImagePreviews();
        }
        aiAttachedFiles.splice(idx, 1);
        renderAiAttachedFiles();
      };
    });
  }

  function renderAiImagePreviews() {
    const grid = document.getElementById("aiImagePreviewGrid");
    if (!grid) return;
    grid.innerHTML = aiSelectedImages.map((img, idx) => `
      <div style="position:relative; border:1px solid var(--border); border-radius:8px; padding:4px; background:var(--bg-elevated);" title="[#${idx}] ${img.name}">
        <img src="${img.dataUrl}" style="width:74px; height:58px; object-fit:cover; border-radius:6px; display:block;" />
        <div class="muted" style="font-size:0.66rem; max-width:74px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; margin-top:2px;">#${idx} ${img.name}</div>
        <button type="button" data-remove-ai-img="${idx}" style="position:absolute; top:-6px; right:-6px; width:20px; height:20px; padding:0; border-radius:50%; background:var(--danger); color:#fff; border:none; font-size:0.7rem;">✕</button>
      </div>
    `).join("");

    grid.querySelectorAll("[data-remove-ai-img]").forEach(btn => {
      btn.onclick = () => {
        const idx = parseInt(btn.getAttribute("data-remove-ai-img"), 10);
        aiSelectedImages.splice(idx, 1);
        renderAiImagePreviews();
      };
    });
  }

  function bindAiModalEvents() {
    document.getElementById("btnCloseAiModal").onclick = closeAiImporterModal;
    document.getElementById("btnCancelAiModal").onclick = closeAiImporterModal;

    document.querySelectorAll('input[name="aiImportMode"]').forEach(r => {
      r.onchange = () => {
        const isAppend = document.querySelector('input[name="aiImportMode"]:checked')?.value === "append";
        document.getElementById("aiAppendTargetWrap").style.display = isAppend ? "block" : "none";
      };
    });

    const docFileInput = document.getElementById("aiDocFileInput");
    docFileInput.onchange = async (e) => {
      await handleIncomingFiles(e.target.files);
      e.target.value = "";
    };

    const imgFileInput = document.getElementById("aiImageFileInput");
    imgFileInput.onchange = async (e) => {
      await handleIncomingFiles(e.target.files);
      e.target.value = "";
    };

    const dropZone = document.getElementById("aiPasteDropZone");
    dropZone.onclick = () => docFileInput.click();
    dropZone.addEventListener("dragover", (e) => {
      e.preventDefault();
      dropZone.style.borderColor = "var(--green-bright)";
    });
    dropZone.addEventListener("dragleave", () => {
      dropZone.style.borderColor = "var(--green-border)";
    });
    dropZone.addEventListener("drop", async (e) => {
      e.preventDefault();
      dropZone.style.borderColor = "var(--green-border)";
      await handleIncomingFiles(e.dataTransfer?.files);
    });

    document.addEventListener("paste", async (e) => {
      const modal = document.getElementById("aiImporterModal");
      if (!modal || !modal.classList.contains("open")) return;
      const items = e.clipboardData?.items;
      if (!items) return;
      const pastedFiles = [];
      for (const item of items) {
        if (item.kind === "file") {
          const f = item.getAsFile();
          if (f) pastedFiles.push(f);
        }
      }
      if (pastedFiles.length > 0) {
        e.preventDefault();
        e.stopImmediatePropagation();
        await handleIncomingFiles(pastedFiles);
        if (typeof showToast === "function") showToast(`Đã nhận ${pastedFiles.length} file/ảnh từ clipboard!`);
      }
    }, true);

    document.getElementById("btnRunAiParse").onclick = runAiExtraction;
  }

  function repairGeminiJsonString(rawStr) {
    let s = String(rawStr || "")
      .replace(/^```json\s*/i, "")
      .replace(/^```\s*/i, "")
      .replace(/```\s*$/i, "")
      .trim();

    s = s.replace(/,\s*([}\]])/g, "$1");

    let out = "";
    let inString = false;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (!inString) {
        if (ch === '"') inString = true;
        out += ch;
        continue;
      }
      if (ch === '"') {
        inString = false;
        out += ch;
        continue;
      }
      if (ch === "\\") {
        const next = s[i + 1] || "";
        if (next === "u" && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 2, i + 6))) {
          out += ch;
        } else if (['"', "\\", "/", "b", "f", "n", "r", "t"].includes(next)) {
          if (["t", "f", "b", "r", "n"].includes(next) && /^[a-zA-Z]/.test(s.slice(i + 2, i + 3))) {
            out += "\\\\";
          } else {
            out += ch;
          }
        } else {
          out += "\\\\";
        }
        continue;
      }
      if (ch === "\n") {
        out += "\\n";
        continue;
      }
      if (ch === "\r") {
        continue;
      }
      out += ch;
    }

    return out.replace(/,\s*([}\]])/g, "$1");
  }

  function parseGeminiExamJson(rawText) {
    try {
      const cleaned = String(rawText || "")
        .replace(/^```json\s*/i, "")
        .replace(/^```\s*/i, "")
        .replace(/```\s*$/i, "")
        .trim();
      return JSON.parse(cleaned);
    } catch (_) {
      const repaired = repairGeminiJsonString(rawText);
      try {
        return JSON.parse(repaired);
      } catch (err2) {
        const start = repaired.indexOf("{");
        const end = repaired.lastIndexOf("}");
        if (start !== -1 && end !== -1 && end > start) {
          const sliced = repaired.slice(start, end + 1).replace(/,\s*([}\]])/g, "$1");
          return JSON.parse(sliced);
        }
        throw err2;
      }
    }
  }

  async function runAiExtraction() {
    const keyInput = document.getElementById("aiModalKeyInput").value.trim();
    if (keyInput) saveGeminiKey(keyInput);
    const apiKey = getGeminiKey();

    if (!apiKey) {
      if (typeof showToast === "function") showToast("Vui lòng nhập Gemini API Key trước!");
      return;
    }

    const rawText = document.getElementById("aiRawTextInput").value.trim();
    const attachedText = aiAttachedFiles
      .filter(f => f.textContent && f.textContent.trim())
      .map(f => `--- File: ${f.name} ---\n${f.textContent.trim()}`)
      .join("\n\n");

    const combinedText = [attachedText, rawText].filter(Boolean).join("\n\n");
    const snapshotImages = aiSelectedImages.slice();

    if (!combinedText && snapshotImages.length === 0) {
      if (typeof showToast === "function") showToast("Hãy add file PDF/văn bản, thêm ảnh hoặc dán nội dung đề!");
      return;
    }

    const subjectHint = document.getElementById("aiSubjectHint").value;
    const titleHint = document.getElementById("aiTitleHint").value.trim();
    const runBtn = document.getElementById("btnRunAiParse");

    setAiStatus("⏳ Gemini đang đọc đề, khoanh vùng hình ảnh minh họa và chuẩn hóa JSON...", false);
    runBtn.disabled = true;

    const imageCatalog = snapshotImages.map((img, i) => `source_index=${i}: "${img.name}"`).join(", ");

    const systemInstruction = `
Bạn là công cụ chuyển đổi đề thi THPTQG Việt Nam sang định dạng JSON chuẩn cho ứng dụng Exam Hub.
CHỈ trả về duy nhất 1 JSON Object hợp lệ, KHÔNG bọc trong markdown \`\`\`json, KHÔNG thêm lời dẫn.

Danh sách ảnh/trang đầu vào: [${imageCatalog || "Không có ảnh"}]

Cấu trúc JSON bắt buộc:
{
  "id": "ma-de-ngan-gon",
  "title": "${titleHint || "Tên đề phù hợp nội dung"}",
  "subject": "${subjectHint || "Toán hoặc Lý hoặc Anh hoặc Khác"}",
  "chapter": "Tên chương / chuyên đề nếu nhận diện được",
  "ly_thuyet": [
    { "heading": "Tiêu đề tóm tắt (nếu đề có phần lý thuyết)", "content": "Nội dung..." }
  ],
  "bai_tap": [
    {
      "id": "q1",
      "type": "mcq",
      "question": "Nội dung câu hỏi (dùng LaTeX $...$ cho công thức toán/lý)",
      "options": ["A. ...", "B. ...", "C. ...", "D. ..."],
      "visual_crop": {
        "source_index": 0,
        "box_2d": [ymin, xmin, ymax, xmax]
      }
    },
    {
      "id": "q2",
      "type": "true_false",
      "question": "Câu dẫn chung của câu Đúng/Sai",
      "items": [
        { "key": "a", "text": "Mệnh đề a" },
        { "key": "b", "text": "Mệnh đề b" },
        { "key": "c", "text": "Mệnh đề c" },
        { "key": "d", "text": "Mệnh đề d" }
      ]
    },
    {
      "id": "q3",
      "type": "fill",
      "question": "Câu hỏi trả lời ngắn / điền số",
      "placeholder": "Nhập đáp án số"
    }
  ],
  "dap_an_giai_thich": {
    "q1": { "answer": "A. ...", "explanation": "Giải thích ngắn gọn, rõ ràng" },
    "q2": {
      "answers": { "a": "Đúng", "b": "Sai", "c": "Đúng", "d": "Sai" },
      "explanation": "Giải thích tổng quát",
      "item_explanations": { "a": "...", "b": "...", "c": "...", "d": "..." }
    },
    "q3": { "answer": "1.5", "explanation": "Cách tính ra kết quả" }
  }
}

Quy tắc quan trọng:
1. TỰ ĐỘNG GẮN HÌNH CHO CÂU HỎI: Nếu câu hỏi có hình vẽ, đồ thị, bảng số liệu, mạch điện, thí nghiệm, hình học... nằm trên ảnh/trang nào, hãy điền "visual_crop" với "source_index" (0-based) và "box_2d": [ymin, xmin, ymax, xmax] theo thang tọa độ chuẩn hóa 0 đến 1000 (0 là trên cùng/trái nhất, 1000 là dưới cùng/phải nhất), bao trọn vùng hình vẽ/đồ thị/bảng số liệu đó (không cắt lẹm chữ trong hình). Nếu câu hỏi KHÔNG có hình vẽ riêng thì bỏ qua trường "visual_crop".
2. Nếu đề gốc có sẵn đáp án/lời giải, hãy trích xuất chính xác. Nếu đề gốc CHƯA có đáp án/lời giải, hãy tự giải chính xác từng câu dựa trên cả văn bản và hình ảnh rồi điền vào "dap_an_giai_thich".
3. Phân loại đúng "type":
   - Trắc nghiệm 4 lựa chọn A, B, C, D -> "mcq" (options phải bắt đầu bằng "A. ", "B. ", "C. ", "D. ").
   - Câu hỏi có các ý a), b), c), d) yêu cầu xét Đúng/Sai -> "true_false".
   - Câu hỏi điền số / trả lời ngắn -> "fill".
   - Câu tự luận dài -> "essay".
4. Công thức toán/lý viết gọn bằng ký hiệu $...$ (ví dụ: $\\Delta U = Q + A$, $3,4 \\cdot 10^5\\text{ J/kg}$).
`;

    const parts = [{ text: systemInstruction }];
    if (combinedText) {
      parts.push({ text: "Nội dung văn bản đề bài:\n" + combinedText });
    }
    snapshotImages.forEach((img, i) => {
      parts.push({ text: `Ảnh/Trang số ${i} (${img.name}):` });
      parts.push({
        inline_data: {
          mime_type: img.mimeType,
          data: img.base64
        }
      });
    });

    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${DEFAULT_MODEL}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts }],
          generationConfig: {
            temperature: 0.1,
            responseMimeType: "application/json"
          }
        })
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error?.message || `Lỗi API (${res.status})`);
      }

      const rawJsonStr = data.candidates?.[0]?.content?.parts?.[0]?.text || "";
      let parsedExam = parseGeminiExamJson(rawJsonStr);

      setAiStatus("✂️ Đang tự động cắt và gắn hình ảnh minh họa vào từng câu hỏi...", false);
      parsedExam = await attachCroppedImagesToExamQuestions(parsedExam, snapshotImages);

      const mode = document.querySelector('input[name="aiImportMode"]:checked')?.value || "new";
      if (mode === "append") {
        const targetId = document.getElementById("aiAppendTargetSelect").value;
        appendExamToExisting(targetId, parsedExam);
      } else {
        addExamToLibrary(parsedExam);
      }

      document.getElementById("aiRawTextInput").value = "";
      aiSelectedImages = [];
      aiAttachedFiles = [];
      renderAiAttachedFiles();
      renderAiImagePreviews();
      setAiStatus("");
      closeAiImporterModal();
    } catch (err) {
      setAiStatus("❌ Lỗi: " + (err.message || "Không thể bóc tách đề."), true);
    } finally {
      runBtn.disabled = false;
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", injectAIControls);
  } else {
    injectAIControls();
  }
})();
