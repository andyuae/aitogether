(function () {
  "use strict";

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  let toastTimer = null;
  function toast(message) {
    let el = document.getElementById("toast");
    if (!el) {
      el = document.createElement("div");
      el.id = "toast";
      el.className = "toast";
      document.body.appendChild(el);
    }
    el.textContent = message;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 2800);
  }

  function openModal(id) {
    const m = document.getElementById(id);
    if (m) m.classList.add("open");
  }

  function closeModal(id) {
    const m = document.getElementById(id);
    if (m) m.classList.remove("open");
  }

  document.addEventListener("click", (e) => {
    const closer = e.target.closest("[data-close]");
    if (closer) {
      const id = closer.getAttribute("data-close");
      if (id) closeModal(id);
    }
    if (e.target.classList && e.target.classList.contains("modal-mask")) {
      e.target.classList.remove("open");
    }
    if (!e.target.closest(".dropdown-wrap")) {
      $$(".dropdown.open").forEach((d) => d.classList.remove("open"));
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      const open = $$(".modal-mask.open").pop();
      if (open) open.classList.remove("open");
      $$(".dropdown.open").forEach((d) => d.classList.remove("open"));
    }
  });

  $$("[data-dropdown]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const dd = document.getElementById(btn.getAttribute("data-dropdown"));
      if (dd) dd.classList.toggle("open");
    });
  });

  let confirmCallback = null;
  const confirmOk = $("#confirmOk");
  if (confirmOk) {
    confirmOk.addEventListener("click", () => {
      const cb = confirmCallback;
      confirmCallback = null;
      closeModal("confirmModal");
      if (typeof cb === "function") cb();
    });
  }

  function askConfirm(title, text, okLabel, cb) {
    const t = $("#confirmTitle");
    const x = $("#confirmText");
    const b = $("#confirmOk");
    if (!t || !x || !b) {
      if (window.confirm(text)) {
        if (typeof cb === "function") cb();
      }
      return;
    }
    t.textContent = title;
    x.textContent = text;
    b.textContent = okLabel || "确认";
    confirmCallback = cb;
    openModal("confirmModal");
  }

  $$(".radio-card").forEach((card) => {
    card.addEventListener("click", () => {
      const group = card.parentElement;
      if (!group) return;
      $$(".radio-card", group).forEach((c) => c.classList.remove("selected"));
      card.classList.add("selected");
      const radio = $("input[type=radio]", card);
      if (radio) radio.checked = true;
    });
  });

  initLogin();
  initChat();
  initHistory();
  initTrash();
  initSettings();

  function initLogin() {
    const form = $("#loginForm");
    if (!form) return;
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const user = $("#loginUser").value.trim();
      const pass = $("#loginPass").value;
      if (!user || !pass) {
        toast("请输入用户名和密码（演示：任意内容即可）");
        return;
      }
      window.location.href = "chat.html";
    });
  }

  function initChat() {
    if (!$("#chatPage")) return;

    // 将每张卡片里的 Markdown 原文渲染为排版后的 HTML
    const markedLib = window.marked;
    $$(".md-source").forEach((src) => {
      const host = src.closest(".md-content");
      if (!host) return;
      const raw = src.textContent || "";
      let html = "";
      try {
        if (markedLib) {
          html =
            typeof markedLib.parse === "function"
              ? markedLib.parse(raw, { gfm: true, breaks: true })
              : markedLib(raw, { gfm: true, breaks: true });
        }
      } catch (err) {
        html = "";
      }
      host.innerHTML = html || "<p>" + raw.replace(/\n/g, "<br>") + "</p>";
    });

    const secBtn = $("#secBtn");
    const secPanel = $("#secPanel");
    if (secBtn && secPanel) {
      secBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        secPanel.classList.toggle("open");
      });
      document.addEventListener("click", (e) => {
        if (!e.target.closest("#secretary")) secPanel.classList.remove("open");
      });
    }

    $$("#topMenu [data-action]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const action = btn.getAttribute("data-action");
        const menu = $("#topMenu");
        if (menu) menu.classList.remove("open");
        if (action === "export") openModal("exportModal");
        if (action === "delete") {
          askConfirm(
            "删除当前对话",
            "删除后会进入回收站，30 天内可以恢复。",
            "移入回收站",
            () => toast("已移入回收站（演示）")
          );
        }
        if (action === "password") openModal("passwordModal");
      });
    });

    const exportConfirm = $("#exportConfirm");
    if (exportConfirm) {
      exportConfirm.addEventListener("click", () => {
        const selected = $("#exportModal .radio-card.selected") || $("#exportModal .radio-card");
        const format = selected ? selected.getAttribute("data-format") : "Word";
        closeModal("exportModal");
        toast("原型演示：将以「" + format + "」格式导出当前对话");
      });
    }

    const newBtn = $("#newConvBtn");
    if (newBtn) newBtn.addEventListener("click", () => toast("已新建对话（演示：当前对话已自动保存到历史）"));

    $$("[data-chip]").forEach((chip) => {
      chip.addEventListener("click", () => chip.classList.toggle("on"));
    });

    const attach = $("#attachBtn");
    if (attach) attach.addEventListener("click", () => toast("原型演示：可选择图片 / Word / Excel / PPT / PDF 附件"));

    const send = $("#sendBtn");
    const input = $("#msgInput");
    const main = $("#chatMain");

    function sendMessage() {
      const text = (input.value || "").trim();
      if (!text) {
        toast("请输入消息内容");
        return;
      }
      const row = document.createElement("div");
      row.className = "user-row";
      row.innerHTML = '<div class="user-bubble"></div>';
      row.firstElementChild.textContent = text;
      const cardsScroll = $(".cards-scroll", main);
      main.insertBefore(row, cardsScroll);
      input.value = "";
      toast("原型演示：正式版会同时发送给 5 个 AI，并逐字显示回答");
      main.scrollTop = main.scrollHeight;
    }

    if (send) send.addEventListener("click", sendMessage);
    if (input) {
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          sendMessage();
        }
      });
    }

    $$(".copy-btn").forEach((b) => b.addEventListener("click", () => toast("已复制该回答（演示）")));

    $$(".expand-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const card = btn.closest(".ai-card");
        if (!card) return;
        const nameEl = $(".ai-name", card);
        const modelEl = $(".model-tag", card);
        const dotEl = $(".provider-dot", card);
        const bodyEl = $(".ai-body", card);
        const title = $("#expandTitle");
        const model = $("#expandModel");
        const dot = $("#expandDot");
        const body = $("#expandBody");
        if (title) title.textContent = nameEl ? nameEl.textContent.trim() : "";
        if (model) model.textContent = modelEl ? modelEl.textContent.trim() : "";
        if (dot && dotEl) dot.className = dotEl.className;
        if (body) body.innerHTML = bodyEl ? bodyEl.innerHTML : "";
        openModal("expandModal");
      });
    });

    const expandCopy = $("#expandCopy");
    if (expandCopy) {
      expandCopy.addEventListener("click", async () => {
        const body = $("#expandBody");
        const text = body ? body.innerText : "";
        try {
          await navigator.clipboard.writeText(text);
          toast("已复制全文（演示）");
        } catch {
          toast("已复制全文（演示）");
        }
      });
    }

    const summaryModal = $("#summaryModal");
    const summaryProgress = $("#summaryProgress");
    const summaryMinutes = $("#summaryMinutes");
    const summaryTabs = $("#summaryTabs");
    const summarySub = $("#summarySub");
    const summaryStop = $("#summaryStop");
    const secViewSub = $("#secViewSub");
    const viewBtn = $("#viewSummaryBtn");
    const analyzeBtn = $("#analyzeBtn");
    let generated = false;
    let generating = false;
    let secTimer = null;
    let completeTimer = null;
    let startTs = 0;

    function setTab(label) {
      if (!summaryTabs) return;
      summaryTabs.innerHTML =
        '<button class="summary-tab active"><strong>第 1 次</strong><small>' + label + "</small></button>";
    }

    function showCompleted() {
      if (!summaryModal) return;
      openModal("summaryModal");
      clearInterval(secTimer);
      clearTimeout(completeTimer);
      generating = false;
      generated = true;
      if (summaryProgress) summaryProgress.classList.add("hidden");
      if (summaryMinutes) summaryMinutes.classList.remove("hidden");
      setTab("12/01 09:12");
      if (summarySub) summarySub.textContent = "5 家参与 · 本会话共 1 次总结";
      if (summaryStop) summaryStop.textContent = "关闭";
      if (secViewSub) secViewSub.textContent = "本会话共 1 次总结";
      if (viewBtn) viewBtn.classList.remove("disabled");
    }

    function startSummary() {
      if (!summaryModal || generating) return;
      if (secPanel) secPanel.classList.remove("open");
      generating = true;
      startTs = Date.now();
      openModal("summaryModal");
      if (summaryProgress) summaryProgress.classList.remove("hidden");
      if (summaryMinutes) summaryMinutes.classList.add("hidden");
      setTab("生成中…");
      if (summarySub) summarySub.textContent = "正在整理第 1 次 · 读的是本会话到目前为止的全部对话";
      if (summaryStop) summaryStop.textContent = "停止";
      const elapsed = $("#elapsed");
      if (elapsed) elapsed.textContent = "0";
      clearInterval(secTimer);
      secTimer = setInterval(() => {
        const el = $("#elapsed");
        if (el) el.textContent = String(Math.round((Date.now() - startTs) / 1000));
      }, 1000);
      clearTimeout(completeTimer);
      completeTimer = setTimeout(() => {
        if (!generating) return;
        generating = false;
        generated = true;
        clearInterval(secTimer);
        if (summaryProgress) summaryProgress.classList.add("hidden");
        if (summaryMinutes) summaryMinutes.classList.remove("hidden");
        setTab("12/01 09:12");
        if (summarySub) summarySub.textContent = "5 家参与 · 本会话共 1 次总结";
        if (summaryStop) summaryStop.textContent = "关闭";
        if (secViewSub) secViewSub.textContent = "本会话共 1 次总结";
        if (viewBtn) viewBtn.classList.remove("disabled");
        toast("会议纪要已生成（演示）");
      }, 3200);
    }

    if (analyzeBtn) analyzeBtn.addEventListener("click", startSummary);

    const secSettingsBtn = $("#secSettingsBtn");
    if (secSettingsBtn) {
      secSettingsBtn.addEventListener("click", () => {
        window.location.href = "settings.html#secretary";
      });
    }

    if (viewBtn) {
      viewBtn.addEventListener("click", () => {
        if (!generated) {
          toast("本会话还没有总结，请先点「分析总结」");
          return;
        }
        showCompleted();
      });
    }

    if (summaryStop) {
      summaryStop.addEventListener("click", () => {
        if (generating) {
          generating = false;
          clearInterval(secTimer);
          clearTimeout(completeTimer);
          closeModal("summaryModal");
          toast("已停止本次总结（演示：不保存半成品）");
          return;
        }
        closeModal("summaryModal");
      });
    }

    const summaryAgain = $("#summaryAgain");
    if (summaryAgain) {
      summaryAgain.addEventListener("click", () => {
        closeModal("summaryModal");
        setTimeout(startSummary, 180);
      });
    }

    const summaryCopy = $("#summaryCopy");
    if (summaryCopy) summaryCopy.addEventListener("click", () => toast("已复制会议纪要（演示）"));

    const summaryDelete = $("#summaryDelete");
    if (summaryDelete) {
      summaryDelete.addEventListener("click", () => {
        askConfirm("删除这次总结", "删除后不可恢复，对话本身不受影响。", "删除", () => {
          generated = false;
          closeModal("summaryModal");
          setTab("生成中…");
          if (summaryProgress) summaryProgress.classList.remove("hidden");
          if (summaryMinutes) summaryMinutes.classList.add("hidden");
          if (summarySub) summarySub.textContent = "正在整理第 1 次 · 读的是本会话到目前为止的全部对话";
          if (summaryStop) summaryStop.textContent = "停止";
          if (secViewSub) secViewSub.textContent = "本会话还没有总结";
          if (viewBtn) viewBtn.classList.add("disabled");
          toast("已删除本次总结（演示）");
        });
      });
    }

    const passwordForm = $("#passwordForm");
    if (passwordForm) {
      passwordForm.addEventListener("submit", (e) => {
        e.preventDefault();
        const oldP = $("#oldPass");
        const newP = $("#newPass");
        const confirmP = $("#confirmPass");
        if (!oldP.value || !newP.value) {
          toast("请填写旧密码和新密码");
          return;
        }
        if (newP.value.length < 8) {
          toast("新密码最短 8 位");
          return;
        }
        if (newP.value !== confirmP.value) {
          toast("两次输入的新密码不一致");
          return;
        }
        closeModal("passwordModal");
        passwordForm.reset();
        toast("密码已修改（演示）");
      });
    }
  }

  function initHistory() {
    if (!$("#historyPage")) return;

    const search = $("#historySearch");
    if (search) {
      search.addEventListener("input", () => {
        const q = search.value.trim().toLowerCase();
        $$("#historyRows .conv-row").forEach((row) => {
          row.style.display = row.textContent.toLowerCase().includes(q) ? "" : "none";
        });
      });
    }

    let renameRow = null;
    $$(".rename-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        renameRow = btn.closest(".conv-row");
        const titleEl = $(".conv-title-text", renameRow);
        const input = $("#renameInput");
        if (input) input.value = titleEl ? titleEl.textContent.trim() : "";
        openModal("renameModal");
      });
    });

    const renameForm = $("#renameForm");
    if (renameForm) {
      renameForm.addEventListener("submit", (e) => {
        e.preventDefault();
        const value = $("#renameInput").value.trim();
        if (!value) {
          toast("标题不能为空");
          return;
        }
        const titleEl = renameRow ? $(".conv-title-text", renameRow) : null;
        if (titleEl) titleEl.textContent = value;
        closeModal("renameModal");
        toast("标题已修改（演示）");
      });
    }

    $$(".delete-conv-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const row = btn.closest(".conv-row");
        askConfirm("删除对话", "删除后会进入回收站，30 天内可以恢复。", "移入回收站", () => {
          if (row) row.remove();
          toast("已移入回收站（演示）");
        });
      });
    });

    $$(".export-conv-btn").forEach((btn) => {
      btn.addEventListener("click", () => toast("原型演示：可选择 Word / PDF / 纯文本导出"));
    });
  }

  function initTrash() {
    if (!$("#trashPage")) return;

    $$(".restore-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const row = btn.closest(".conv-row");
        if (row) row.remove();
        toast("已恢复对话（演示）");
      });
    });

    $$(".purge-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const row = btn.closest(".conv-row");
        askConfirm("彻底删除", "彻底删除后不可恢复，包含附件与纪要。", "彻底删除", () => {
          if (row) row.remove();
          toast("已彻底删除（演示）");
        });
      });
    });
  }

  function initSettings() {
    if (!$("#settingsPage")) return;

    const tabs = $$(".settings-nav button");
    function activate(tab) {
      if (!tab) return;
      const key = tab.getAttribute("data-tab");
      tabs.forEach((t) => t.classList.toggle("active", t === tab));
      $$(".settings-section").forEach((s) => s.classList.toggle("active", s.id === "section-" + key));
      if (window.history && window.history.replaceState) {
        window.history.replaceState(null, "", "#" + key);
      }
    }
    tabs.forEach((t) => t.addEventListener("click", () => activate(t)));
    const hash = window.location.hash.replace("#", "");
    const initialTab = tabs.find((t) => t.getAttribute("data-tab") === hash);
    activate(initialTab || tabs[0]);

    $$(".provider-card").forEach((card) => {
      const result = $(".test-result", card);
      const saveKey = $("[data-save-key]", card);
      if (saveKey) {
        saveKey.addEventListener("click", () => {
          const input = $("[data-key-input]", card);
          if (!input || !input.value.trim()) {
            toast("请输入新密钥（演示）");
            return;
          }
          input.value = "";
          toast("密钥已加密保存（演示：页面只显示「已配置」）");
        });
      }

      const test = $("[data-test]", card);
      if (test) {
        test.addEventListener("click", () => {
          test.disabled = true;
          if (result) {
            result.classList.add("show");
            result.classList.remove("fail");
            result.textContent = "测试中…";
          }
          setTimeout(() => {
            test.disabled = false;
            if (result) result.textContent = "连接成功 · 320ms";
            toast("连接成功（演示）");
          }, 900);
        });
      }

      const saveUrl = $("[data-save-url]", card);
      if (saveUrl) saveUrl.addEventListener("click", () => toast("接口地址已保存（演示）"));

      const fetchModels = $("[data-fetch]", card);
      if (fetchModels) {
        fetchModels.addEventListener("click", () => {
          const box = $(".models-box", card);
          if (box) box.classList.remove("hidden");
          toast("已拉取模型列表（演示）：勾选即保存");
        });
      }
    });

    const testAll = $("#testAll");
    if (testAll) {
      testAll.addEventListener("click", () => {
        const list = $("#testAllResults");
        if (!list) return;
        list.classList.remove("hidden");
        list.innerHTML = "";
        const cards = $$(".provider-card");
        let i = 0;
        function next() {
          if (i >= cards.length) {
            toast("全部测试完成（演示）");
            return;
          }
          const card = cards[i];
          const nameEl = $(".provider-head h3", card);
          const name = nameEl ? nameEl.textContent.trim() : "平台";
          const line = document.createElement("div");
          line.className = "small";
          line.textContent = name + "：测试中…";
          list.appendChild(line);
          setTimeout(() => {
            line.textContent = name + "：连接成功 · 320ms";
            i += 1;
            next();
          }, 650);
        }
        next();
      });
    }

    $$(".radio-card input[name=summaryModel]").forEach((radio) => {
      radio.addEventListener("change", () => {
        $$(".radio-card").forEach((card) => {
          const input = $("input[name=summaryModel]", card);
          if (input) card.classList.toggle("selected", input.checked);
        });
      });
    });

    const saveSecretary = $("#saveSecretary");
    if (saveSecretary) saveSecretary.addEventListener("click", () => toast("小秘书设置已保存（演示）"));

    const priceBtn = $("#priceBtn");
    if (priceBtn) priceBtn.addEventListener("click", () => openModal("priceModal"));

    const priceSave = $("#priceSave");
    if (priceSave) {
      priceSave.addEventListener("click", () => {
        closeModal("priceModal");
        toast("价格已保存（演示）");
      });
    }

    const addUserBtn = $("#addUserBtn");
    if (addUserBtn) addUserBtn.addEventListener("click", () => openModal("addUserModal"));

    const addUserForm = $("#addUserForm");
    if (addUserForm) {
      addUserForm.addEventListener("submit", (e) => {
        e.preventDefault();
        const name = $("#newUsername");
        const pass = $("#newUserPass");
        if (!name.value.trim()) {
          toast("请输入用户名");
          return;
        }
        if (pass.value.length < 8) {
          toast("密码最短 8 位");
          return;
        }
        const rows = $("#userRows");
        const tr = document.createElement("tr");
        tr.innerHTML =
          '<td><strong></strong></td><td><span class="badge success status-badge">启用</span></td>' +
          '<td class="muted">2026/12/01</td><td class="muted">—</td>' +
          '<td><div class="row-actions">' +
          '<button class="link-btn edit-user">编辑</button>' +
          '<button class="link-btn toggle-user">停用</button>' +
          '<button class="link-btn link-danger delete-user">删除</button>' +
          "</div></td>";
        $("strong", tr).textContent = name.value.trim();
        if (rows) rows.appendChild(tr);
        name.value = "";
        pass.value = "";
        closeModal("addUserModal");
        toast("已新增用户（演示）");
      });
    }

    document.addEventListener("click", (e) => {
      const toggle = e.target.closest(".toggle-user");
      if (toggle) {
        const tr = toggle.closest("tr");
        const badge = $(".status-badge", tr);
        const isOn = badge && badge.textContent.trim() === "启用";
        if (badge) {
          badge.textContent = isOn ? "停用" : "启用";
          badge.className = "badge status-badge " + (isOn ? "danger" : "success");
        }
        toggle.textContent = isOn ? "启用" : "停用";
        toast(isOn ? "账号已停用（演示）" : "账号已启用（演示）");
        return;
      }
      const del = e.target.closest(".delete-user");
      if (del) {
        const tr = del.closest("tr");
        askConfirm("删除用户", "删除后该账号及其对话、附件将被永久删除，不可恢复。", "永久删除", () => {
          if (tr) tr.remove();
          toast("用户已删除（演示）");
        });
        return;
      }
      const edit = e.target.closest(".edit-user");
      if (edit) {
        toast("修改用户（演示）：正式版会弹出编辑表单");
        return;
      }
      const adminPwd = e.target.closest(".admin-password");
      if (adminPwd) {
        toast("原型演示：修改超级管理员密码（仅允许改密码，服务器校验）");
      }
    });
  }
})();
