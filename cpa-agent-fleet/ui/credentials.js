"use strict";

(() => {
  const DB = "cpa-agent-fleet-credentials-v1";
  const STORE = "local";
  const ID = "management";
  const associatedData = new TextEncoder().encode("CPA Agent Fleet password v1|" + location.origin);
  const available = Boolean(window.isSecureContext && window.crypto?.subtle && window.indexedDB);

  function open() {
    return new Promise((resolve, reject) => {
      if (!available) { reject(new Error("此页面环境不支持保存密钥")); return; }
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(new Error("无法打开浏览器凭据存储"));
      req.onblocked = () => reject(new Error("浏览器凭据存储被占用"));
    });
  }

  async function access(mode, operation) {
    const db = await open();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const req = operation(tx.objectStore(STORE));
        tx.oncomplete = () => resolve(req.result);
        tx.onabort = tx.onerror = () => reject(new Error("无法访问浏览器凭据存储"));
      });
    } finally { db.close(); }
  }

  async function save(secret) {
    if (typeof secret !== "string" || !secret || secret.length > 4096) throw new Error("管理密钥格式无效");
    const key = await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:associatedData},key,new TextEncoder().encode(secret));
    await access("readwrite", store => store.put({key,iv,data},ID));
  }

  async function read() {
    if (!available) return "";
    const entry = await access("readonly", store => store.get(ID));
    if (!entry) return "";
    const text = await crypto.subtle.decrypt({name:"AES-GCM",iv:entry.iv,additionalData:associatedData},entry.key,entry.data);
    return new TextDecoder().decode(text);
  }

  async function forget() {
    if (available) await access("readwrite", store => store.delete(ID));
  }

  window.fleetCredentials = Object.freeze({available, save, read, forget});
})();
