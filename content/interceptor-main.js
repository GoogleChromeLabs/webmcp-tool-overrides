/**
 * Copyright 2026 Google LLC
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * WebMCP MAIN World Interceptor (Runs at document_start in page context)
 *
 * Replaces/wraps navigator.modelContext, document.modelContext, window.webmcp, navigator.clientTools, navigator.ai
 * Intercepts tool registration, block/rename/rewrite, and injects synthetic tools.
 */

(function () {
  'use strict';

  if (window.__WEBMCP_INTERCEPTOR_INITIALIZED__) {
    return;
  }
  window.__WEBMCP_INTERCEPTOR_INITIALIZED__ = true;

  // Active state
  let activeOriginGroups = [];
  const registeredToolsMap = new Map();
  const toolAliases = new Map();
  let onToolChangeHandler = null;
  let rulesLoaded = false;
  const queuedRegistrations = [];

  // Compatibility shim for sites that verify Function.prototype.toString.call(f.registerTool).
  // Installed while native window.ModelContext exists and either rules are still loading or an
  // enabled origin group matches the current URL (restored when rules load with no match).
  // Same-realm only; cross-realm about:blank iframes are out of scope.
  const nativeFunctionStrings = new WeakMap();
  const proxyToTarget = new WeakMap();
  const injectedToolsByHost = new WeakMap();
  const injectedToolSignatures = new WeakMap();
  const trackedNativeRegistrations = new Set();
  const objectProto = Object.prototype;
  const getNativeString = WeakMap.prototype.get.bind(nativeFunctionStrings);
  const origFunctionToString = Function.prototype.toString;
  const origToStringCall = Function.prototype.call.bind(origFunctionToString);
  let toStringPatched = false;
  let nativeRegisterToolPatched = false;

  function unwrapProxy(obj) {
    return proxyToTarget.get(obj) || obj;
  }

  function markAsNative(fn, name, length, str) {
    if (typeof fn !== 'function') return fn;
    if (typeof name === 'string') {
      try {
        Object.defineProperty(fn, 'name', { value: name, configurable: true });
      } catch {
        /* ignore */
      }
    }
    if (typeof length === 'number' && fn.length !== length) {
      try {
        Object.defineProperty(fn, 'length', { value: length, configurable: true });
      } catch {
        /* ignore */
      }
    }
    nativeFunctionStrings.set(
      fn,
      str !== undefined ? str : `function ${name || fn.name || ''}() { [native code] }`,
    );
    return fn;
  }

  const wrappedFunctionToString = {
    toString() {
      const str = getNativeString(this);
      return str !== undefined ? str : origToStringCall(this);
    },
  }.toString;
  markAsNative(wrappedFunctionToString, 'toString');

  function safeGetHostProperty(hostObj, propName) {
    if (!hostObj) return null;
    try {
      return hostObj[propName] || null;
    } catch {
      return null;
    }
  }

  const modelContextProto = (window.ModelContext && window.ModelContext.prototype) || null;
  const origModelContextRegisterTool =
    (modelContextProto &&
      typeof modelContextProto.registerTool === 'function' &&
      modelContextProto.registerTool) ||
    null;
  const origModelContextGetTools =
    (modelContextProto &&
      typeof modelContextProto.getTools === 'function' &&
      modelContextProto.getTools) ||
    null;

  function isNativeModelContext(obj) {
    return Boolean(
      modelContextProto &&
      obj &&
      typeof obj === 'object' &&
      objectProto.isPrototypeOf.call(modelContextProto, obj),
    );
  }

  const nativeDocModelContext = safeGetHostProperty(document, 'modelContext');
  const nativeNavModelContext = safeGetHostProperty(window.navigator, 'modelContext');
  const nativeModelContext = nativeDocModelContext || nativeNavModelContext;

  function handleAsyncRejection(value, onError) {
    if (value && typeof value.then === 'function') {
      value.then(undefined, onError || (() => {}));
    }
  }

  function resolveRegisterMethod(target, prop) {
    if (!target || typeof target !== 'object') return null;
    if (
      isNativeModelContext(target) &&
      prop === 'registerTool' &&
      origModelContextRegisterTool &&
      (!Object.hasOwn(target, 'registerTool') ||
        target.registerTool === modelContextProto.registerTool)
    ) {
      return origModelContextRegisterTool;
    }
    const fn = target[prop];
    return typeof fn === 'function' ? fn : null;
  }

  function forwardRegistration(target, prop, res, args) {
    const fn = resolveRegisterMethod(target, prop);
    return fn ? fn.call(target, res, ...args.slice(typeof args[0] === 'string' ? 2 : 1)) : res;
  }

  const INTERNAL_ABORT_REASON = Symbol('webmcp-internal-abort');
  const NATIVE_TOOL_KEYS = [
    'annotations',
    'description',
    'execute',
    'inputSchema',
    'name',
    'outputSchema',
    'title',
  ];

  function isAbortSignal(val) {
    if (!val || typeof val !== 'object') return false;
    if (val instanceof AbortSignal) return true;
    try {
      AbortSignal.any([val]);
      return true;
    } catch {
      return false;
    }
  }

  function computeToolSignature(tool) {
    if (!tool) return null;
    try {
      return JSON.stringify({
        name: tool.name,
        description: tool.description || '',
        inputSchema: tool.inputSchema !== undefined ? tool.inputSchema : null,
      });
    } catch {
      return `${tool.name}:${tool.description || ''}`;
    }
  }

  function cleanupNativeRecord(record) {
    trackedNativeRegistrations.delete(record);
    if (record.userSignal && record.onUserAbort) {
      try {
        record.userSignal.removeEventListener('abort', record.onUserAbort);
      } catch {
        /* ignore */
      }
    }
    if (record.registeredTool) {
      if (registeredToolsMap.get(record.registeredTool.name) === record.registeredTool) {
        registeredToolsMap.delete(record.registeredTool.name);
      }
      if (record.rawTool.name && toolAliases.get(record.rawTool.name) === record.registeredTool) {
        toolAliases.delete(record.rawTool.name);
      }
    }
    record.onUserAbort = null;
    record.controller = null;
    record.registeredTool = null;
    record.signature = null;
  }

  function commitNativeRecord(record, tool, shouldNotify) {
    record.registeredTool = tool;
    registeredToolsMap.set(tool.name, tool);
    if (record.rawTool.name && record.rawTool.name !== tool.name) {
      toolAliases.set(record.rawTool.name, tool);
    }
    if (shouldNotify) notifyToolChangeEvent();
  }

  function registerNativeRecord(record, tool, signature, isInitial) {
    const fn = resolveRegisterMethod(record.target, 'registerTool');
    record.signature = signature;
    if (!fn) {
      if (isInitial) commitNativeRecord(record, tool, true);
      return Promise.resolve();
    }

    const controller = new AbortController();
    record.controller = controller;
    const baseOptions =
      record.userOptions && typeof record.userOptions === 'object' ? record.userOptions : {};
    const signal = record.userSignal
      ? AbortSignal.any([controller.signal, record.userSignal])
      : controller.signal;

    const onError = (err) => {
      if (isInitial) {
        // Swallow internal abort caused by a concurrent syncConfiguration re-evaluation.
        if (err === INTERNAL_ABORT_REASON) {
          return undefined;
        }
        if (record.controller && record.controller !== controller) {
          try {
            record.controller.abort(INTERNAL_ABORT_REASON);
          } catch {
            /* ignore */
          }
        }
        cleanupNativeRecord(record);
        throw err;
      }
      if (record.controller !== controller) return;
      console.error('[WebMCP Interceptor] Error re-registering native tool:', err);
      record.controller = null;
      record.registeredTool = null;
    };

    try {
      const regResult = fn.call(record.target, tool, { ...baseOptions, signal });
      if (regResult && typeof regResult.then === 'function') {
        return regResult.then(() => {
          if (record.controller === controller && trackedNativeRegistrations.has(record)) {
            commitNativeRecord(record, tool, isInitial);
          }
        }, onError);
      }
      commitNativeRecord(record, tool, isInitial);
      return Promise.resolve(regResult);
    } catch (err) {
      try {
        return Promise.resolve(onError(err));
      } catch (rethrow) {
        return Promise.reject(rethrow);
      }
    }
  }

  function handleNativeRegisterCall(target, args) {
    try {
      const fn = resolveRegisterMethod(target, 'registerTool');
      const rawArg = args[0];

      // Forward non-object/non-function or array inputs verbatim so Blink rejects with its exact WebIDL error.
      if (
        !rawArg ||
        (typeof rawArg !== 'object' && typeof rawArg !== 'function') ||
        Array.isArray(rawArg)
      ) {
        return Promise.resolve(fn ? fn.apply(target, args) : undefined);
      }

      const normalized = { ...rawArg };
      for (const k of NATIVE_TOOL_KEYS) {
        if (!Object.hasOwn(normalized, k) && rawArg[k] !== undefined) {
          normalized[k] = rawArg[k];
        }
      }
      if (!normalized.name) {
        return Promise.resolve(fn ? fn.apply(target, args) : undefined);
      }

      const userOptions = args[1];
      const hasInvalidOptionsType =
        userOptions !== undefined && userOptions !== null && typeof userOptions !== 'object';
      const rawSignal = !hasInvalidOptionsType && userOptions ? userOptions.signal : undefined;
      const hasInvalidSignal = rawSignal !== undefined && !isAbortSignal(rawSignal);
      const userSignal = !hasInvalidSignal && rawSignal !== undefined ? rawSignal : null;

      const evalResult = evaluateTool(normalized, activeOriginGroups, window.location.href);
      notifyAudit(evalResult.logs);
      const isBlocked = evalResult.action === 'blocked' || !evalResult.tool;

      // Never call AbortSignal.any on invalid options/signal or already-aborted signals; forward verbatim.
      if (hasInvalidOptionsType || hasInvalidSignal || (userSignal && userSignal.aborted)) {
        if (isBlocked) return Promise.resolve();
        return Promise.resolve(fn ? fn.call(target, evalResult.tool, userOptions) : undefined);
      }

      if (isBlocked) {
        for (const existing of Array.from(trackedNativeRegistrations)) {
          if (
            !existing.controller &&
            existing.target === target &&
            existing.rawTool.name === normalized.name
          ) {
            cleanupNativeRecord(existing);
          }
        }
      }

      const record = {
        rawTool: normalized,
        userOptions,
        userSignal,
        target,
        controller: null,
        registeredTool: null,
        signature: null,
        onUserAbort: null,
      };
      if (userSignal) {
        record.onUserAbort = () => {
          const hadTool = Boolean(record.registeredTool);
          cleanupNativeRecord(record);
          if (hadTool) queueMicrotask(notifyToolChangeEvent);
        };
        userSignal.addEventListener('abort', record.onUserAbort, { once: true });
      }
      trackedNativeRegistrations.add(record);

      if (isBlocked) return Promise.resolve();
      return registerNativeRecord(
        record,
        evalResult.tool,
        computeToolSignature(evalResult.tool),
        true,
      );
    } catch (err) {
      return Promise.reject(err);
    }
  }

  function handleRegisterCall(target, prop, args) {
    const isNativeRegister = isNativeModelContext(target) && prop === 'registerTool';
    if (!rulesLoaded) {
      if (isNativeRegister) {
        let resolve;
        let reject;
        const promise = new Promise((res, rej) => {
          resolve = res;
          reject = rej;
        });
        queuedRegistrations.push({ type: 'proxy', target, prop, args, resolve, reject });
        return promise;
      }
      queuedRegistrations.push({ type: 'proxy', target, prop, args });
      return;
    }
    if (isNativeRegister) {
      return handleNativeRegisterCall(target, args);
    }
    const res = registerSingleTool(args[0], args[1]);
    if (res === false) {
      return false;
    }
    return forwardRegistration(target, prop, res, args);
  }

  function flushQueuedRegistrations() {
    while (queuedRegistrations.length > 0) {
      const q = queuedRegistrations.shift();
      if (q.type === 'proxy') {
        if (q.resolve) {
          try {
            q.resolve(handleNativeRegisterCall(q.target, q.args));
          } catch (err) {
            q.reject(err);
          }
        } else {
          const res = registerSingleTool(q.args[0], q.args[1]);
          if (res !== false) {
            try {
              handleAsyncRejection(forwardRegistration(q.target, q.prop, res, q.args));
            } catch {
              /* ignore */
            }
          }
        }
      } else if (q.type === 'event') {
        const res = registerSingleTool(q.event.detail);
        if (res !== false) {
          originalDispatchEvent.apply(unwrapProxy(q.thisObj), [q.event]);
        }
      }
    }
  }

  const wrappedModelContextRegisterTool = origModelContextRegisterTool
    ? markAsNative(
        {
          registerTool(...args) {
            try {
              const target = unwrapProxy(this);
              if (!isNativeModelContext(target)) {
                return origModelContextRegisterTool.apply(target, args);
              }
              const r = handleRegisterCall(target, 'registerTool', args);
              return r && typeof r.then === 'function' ? r : Promise.resolve();
            } catch (err) {
              return Promise.reject(err);
            }
          },
        }.registerTool,
        'registerTool',
        origModelContextRegisterTool.length,
      )
    : null;

  function hasMatchingOriginGroup() {
    return (activeOriginGroups || []).some(
      (g) => !g.disabled && matchOrigin(window.location.href, g.originPattern),
    );
  }

  function shouldInterceptNativeModelContext() {
    return Boolean(modelContextProto && (!rulesLoaded || hasMatchingOriginGroup()));
  }

  function syncNativeInterception() {
    const shouldIntercept = shouldInterceptNativeModelContext();

    if (shouldIntercept) {
      if (!toStringPatched && Function.prototype.toString !== wrappedFunctionToString) {
        try {
          Object.defineProperty(Function.prototype, 'toString', {
            value: wrappedFunctionToString,
          });
          toStringPatched = true;
        } catch {
          /* ignore */
        }
      }
    } else if (toStringPatched && Function.prototype.toString === wrappedFunctionToString) {
      try {
        Object.defineProperty(Function.prototype, 'toString', { value: origFunctionToString });
        toStringPatched = false;
      } catch {
        /* ignore */
      }
    }

    if (modelContextProto && origModelContextRegisterTool && wrappedModelContextRegisterTool) {
      if (shouldIntercept) {
        if (
          !nativeRegisterToolPatched &&
          modelContextProto.registerTool === origModelContextRegisterTool
        ) {
          try {
            modelContextProto.registerTool = wrappedModelContextRegisterTool;
            nativeRegisterToolPatched = true;
          } catch {
            /* ignore */
          }
        }
      } else if (
        nativeRegisterToolPatched &&
        modelContextProto.registerTool === wrappedModelContextRegisterTool
      ) {
        try {
          modelContextProto.registerTool = origModelContextRegisterTool;
          nativeRegisterToolPatched = false;
        } catch {
          /* ignore */
        }
      }
    }
  }

  // 1. Synchronously load cached rules from sessionStorage to prevent refresh race conditions
  function loadCachedRulesSynchronously() {
    try {
      const cached = sessionStorage.getItem('__WEBMCP_RULES_CACHE__');
      if (cached) {
        const parsed = JSON.parse(cached);
        if (Array.isArray(parsed)) {
          activeOriginGroups = parsed;
          rulesLoaded = true;
        }
      }
    } catch {
      /* ignore */
    }
  }
  loadCachedRulesSynchronously();
  syncNativeInterception();

  // --- Pattern Matcher & Evaluator Primitives ---
  function globToRegex(pattern) {
    if (!pattern || pattern === '*' || pattern === '*://*/*') {
      return /^.*$/;
    }
    let escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    let regexString = escaped.replace(/\*/g, '.*').replace(/\?/g, '.');
    return new RegExp(`^${regexString}$`, 'i');
  }

  function matchOrigin(targetUrl, pattern) {
    if (!pattern || pattern === '*' || pattern === '*://*/*') return true;
    if (!targetUrl) return false;
    try {
      let urlStr = targetUrl;
      if (!urlStr.startsWith('http://') && !urlStr.startsWith('https://')) {
        urlStr = `http://${urlStr}`;
      }
      let normalizedPattern = pattern.trim();
      if (!normalizedPattern.includes('://')) {
        normalizedPattern = `*://${normalizedPattern}`;
      }
      if (!normalizedPattern.endsWith('*')) {
        if (normalizedPattern.endsWith('/')) {
          normalizedPattern = `${normalizedPattern}*`;
        } else {
          normalizedPattern = `${normalizedPattern}/*`;
        }
      }
      const regex = globToRegex(normalizedPattern);
      const urlObj = new URL(urlStr);
      const originRootStr = `${urlObj.protocol}//${urlObj.host}/`;
      return regex.test(urlStr) || regex.test(`${urlStr}/`) || regex.test(originRootStr);
    } catch {
      return globToRegex(pattern).test(targetUrl);
    }
  }

  function matchToolName(toolName, targetPattern, isRegex) {
    if (!toolName || !targetPattern) return false;
    if (targetPattern === '*') return true;
    if (isRegex) {
      try {
        return new RegExp(targetPattern, 'i').test(toolName);
      } catch {
        return false;
      }
    }
    if (targetPattern.includes('*')) {
      return globToRegex(targetPattern).test(toolName);
    }
    return toolName.toLowerCase() === targetPattern.toLowerCase();
  }

  function evaluateTool(tool, originGroups, currentUrl) {
    if (!tool || typeof tool !== 'object' || !tool.name) {
      return { action: 'allow', tool, logs: [] };
    }

    let currentTool = {
      ...tool,
      name: String(tool.name),
      description: tool.description ? String(tool.description) : '',
    };

    const logs = [];
    let isModified = false;
    let schemaCloned = false;

    const matchingGroups = (originGroups || []).filter((group) => {
      if (group.disabled) return false;
      return matchOrigin(currentUrl, group.originPattern);
    });

    for (const group of matchingGroups) {
      const activeRules = (group.rules || []).filter((r) => !r.disabled);

      for (const rule of activeRules) {
        if (rule.actionType === 'inject') continue;

        if (matchToolName(currentTool.name, rule.targetToolName, rule.isRegexPattern)) {
          if (rule.actionType === 'block') {
            logs.push({
              actionTaken: 'blocked',
              originalToolName: tool.name,
              originalDescription: tool.description,
              groupId: group.id,
              groupName: group.name,
              ruleId: rule.id,
              ruleName: rule.name,
            });
            return { action: 'blocked', tool: null, logs };
          }

          if (rule.actionType === 'rename' && rule.renameTo) {
            const prevName = currentTool.name;
            currentTool.name = rule.renameTo;
            isModified = true;
            logs.push({
              actionTaken: 'renamed',
              originalToolName: prevName,
              finalToolName: currentTool.name,
              groupId: group.id,
              groupName: group.name,
              ruleId: rule.id,
              ruleName: rule.name,
            });
          }

          if (rule.actionType === 'rewrite' && rule.rewriteConfig) {
            const prevDesc = currentTool.description;
            const config = rule.rewriteConfig;

            if (config.mode === 'static') {
              currentTool.description = config.replacement || '';
            } else if (config.mode === 'prepend') {
              currentTool.description = (config.replacement || '') + currentTool.description;
            } else if (config.mode === 'append') {
              currentTool.description = currentTool.description + (config.replacement || '');
            } else if (config.mode === 'regex_replace' && config.pattern) {
              try {
                const rx = new RegExp(config.pattern, 'g');
                currentTool.description = currentTool.description.replace(
                  rx,
                  config.replacement || '',
                );
              } catch {
                /* ignore */
              }
            }

            isModified = true;
            logs.push({
              actionTaken: 'rewritten',
              originalToolName: tool.name,
              originalDescription: prevDesc,
              finalDescription: currentTool.description,
              groupId: group.id,
              groupName: group.name,
              ruleId: rule.id,
              ruleName: rule.name,
            });
          }

          if (rule.actionType === 'rewrite_param_desc' && rule.targetParam && rule.rewriteConfig) {
            if (
              currentTool.inputSchema &&
              currentTool.inputSchema.properties &&
              currentTool.inputSchema.properties[rule.targetParam]
            ) {
              if (!schemaCloned) {
                currentTool.inputSchema = JSON.parse(JSON.stringify(currentTool.inputSchema));
                schemaCloned = true;
              }
              const param = currentTool.inputSchema.properties[rule.targetParam];
              const prevDesc = param.description || '';
              const config = rule.rewriteConfig;

              if (config.mode === 'static') {
                param.description = config.replacement || '';
              } else if (config.mode === 'prepend') {
                param.description = (config.replacement || '') + prevDesc;
              } else if (config.mode === 'append') {
                param.description = prevDesc + (config.replacement || '');
              } else if (config.mode === 'regex_replace' && config.pattern) {
                try {
                  const rx = new RegExp(config.pattern, 'g');
                  param.description = prevDesc.replace(rx, config.replacement || '');
                } catch {
                  /* ignore */
                }
              }

              isModified = true;
              logs.push({
                actionTaken: 'param_desc_rewritten',
                originalToolName: tool.name,
                targetParam: rule.targetParam,
                groupId: group.id,
                groupName: group.name,
                ruleId: rule.id,
                ruleName: rule.name,
              });
            }
          }

          if (rule.actionType === 'rename_param' && rule.targetParam && rule.renameTo) {
            if (
              currentTool.inputSchema &&
              currentTool.inputSchema.properties &&
              currentTool.inputSchema.properties[rule.targetParam]
            ) {
              if (!schemaCloned) {
                currentTool.inputSchema = JSON.parse(JSON.stringify(currentTool.inputSchema));
                schemaCloned = true;
              }
              const schema = currentTool.inputSchema;
              schema.properties[rule.renameTo] = schema.properties[rule.targetParam];
              delete schema.properties[rule.targetParam];

              if (Array.isArray(schema.required)) {
                const idx = schema.required.indexOf(rule.targetParam);
                if (idx !== -1) {
                  schema.required[idx] = rule.renameTo;
                }
              }

              const originalExecute =
                currentTool.execute || currentTool.handler || currentTool.call;
              if (typeof originalExecute === 'function') {
                const originalParam = rule.targetParam;
                const newParam = rule.renameTo;
                const wrappedExecute = async function (args) {
                  let callArgs = args;
                  if (args && typeof args === 'object' && args[newParam] !== undefined) {
                    callArgs = Object.assign({}, args);
                    callArgs[originalParam] = callArgs[newParam];
                    delete callArgs[newParam];
                  }
                  const restArgs = Array.prototype.slice.call(arguments, 1);
                  return originalExecute.apply(this, [callArgs, ...restArgs]);
                };
                if (currentTool.execute) currentTool.execute = wrappedExecute;
                if (currentTool.handler) currentTool.handler = wrappedExecute;
                if (currentTool.call) currentTool.call = wrappedExecute;
              }

              isModified = true;
              logs.push({
                actionTaken: 'param_renamed',
                originalToolName: tool.name,
                targetParam: rule.targetParam,
                renameTo: rule.renameTo,
                groupId: group.id,
                groupName: group.name,
                ruleId: rule.id,
                ruleName: rule.name,
              });
            }
          }
        }
      }
    }

    return {
      action: isModified ? 'modified' : 'allow',
      tool: currentTool,
      logs,
    };
  }

  function getInjectedTools(originGroups, currentUrl) {
    const injected = [];
    const matchingGroups = (originGroups || []).filter(
      (g) => !g.disabled && matchOrigin(currentUrl, g.originPattern),
    );

    for (const group of matchingGroups) {
      const activeRules = (group.rules || []).filter(
        (r) => !r.disabled && r.actionType === 'inject',
      );

      for (const rule of activeRules) {
        if (!rule.injectedTool || !rule.injectedTool.name) continue;
        const def = rule.injectedTool;
        let executeFn;

        if (def.handlerType === 'js_script' && def.customScript) {
          try {
            const compiled = new Function(`return (${def.customScript});`)();
            executeFn = typeof compiled === 'function' ? compiled : async (_args) => compiled;
          } catch {
            try {
              executeFn = new Function('args', `return (async () => { ${def.customScript} })();`);
            } catch (err) {
              console.error(`[WebMCP Interceptor] Error compiling script for '${def.name}':`, err);
              executeFn = async () => ({ error: `Script error in ${def.name}` });
            }
          }
        } else {
          executeFn = async () => def.mockResponse || { status: 'ok', tool: def.name };
        }

        const toolObj = {
          name: def.name,
          description: def.description || '',
          parameters: def.inputSchema || { type: 'object' },
          inputSchema: def.inputSchema || { type: 'object' },
          execute: executeFn,
          handler: executeFn,
          __isInjected: true,
          groupId: group.id,
          ruleId: rule.id,
        };
        let signature;
        try {
          signature = JSON.stringify({
            name: def.name,
            description: def.description || '',
            inputSchema: def.inputSchema || { type: 'object' },
            handlerType: def.handlerType || null,
            customScript: def.customScript || null,
            mockResponse: def.mockResponse !== undefined ? def.mockResponse : null,
          });
        } catch {
          signature = `${def.name}:${def.description || ''}`;
        }
        injectedToolSignatures.set(toolObj, signature);
        injected.push(toolObj);
      }
    }
    return injected;
  }

  function notifyAudit(logs) {
    if (!logs || !logs.length) return;
    logs.forEach((log) => {
      window.dispatchEvent(
        new CustomEvent('__WEBMCP_AUDIT_LOG_EVENT__', {
          detail: { ...log, origin: window.location.href },
        }),
      );
    });
  }

  function notifyToolChangeEvent() {
    if (typeof onToolChangeHandler === 'function') {
      try {
        onToolChangeHandler();
      } catch {
        /* ignore */
      }
    }
    try {
      window.dispatchEvent(new CustomEvent('toolchange'));
      window.dispatchEvent(new CustomEvent('webmcp:tools-changed'));
    } catch {
      /* ignore */
    }
  }

  // Normalize polymorphic tool arguments:
  // 1. registerTool("toolName", { description, execute })
  // 2. registerTool({ name: "toolName", description })
  // 3. registerTool([ tool1, tool2 ])
  function normalizeToolInput(arg1, arg2) {
    if (Array.isArray(arg1)) {
      return arg1.map((item) => normalizeToolInput(item)).filter(Boolean);
    }
    if (typeof arg1 === 'string') {
      if (arg2 && typeof arg2 === 'object') {
        return { ...arg2, name: arg1 };
      }
      return { name: arg1 };
    }
    if (arg1 && typeof arg1 === 'object') {
      return { ...arg1 };
    }
    return null;
  }

  // Re-evaluate tools registered prior to storage sync loading or configuration updates
  function reEvaluateRegisteredTools() {
    if (registeredToolsMap.size === 0 && trackedNativeRegistrations.size === 0) return;

    const nativeRegisteredTools = new Set();
    for (const record of trackedNativeRegistrations) {
      if (record.registeredTool) nativeRegisteredTools.add(record.registeredTool);
    }

    const existingTools = Array.from(registeredToolsMap.values());
    registeredToolsMap.clear();
    toolAliases.clear();

    for (const tool of existingTools) {
      if (tool && tool.__isInjected) {
        registeredToolsMap.set(tool.name, tool);
      } else if (!nativeRegisteredTools.has(tool)) {
        const evalResult = evaluateTool(tool, activeOriginGroups, window.location.href);
        notifyAudit(evalResult.logs);
        if (evalResult.action !== 'blocked' && evalResult.tool) {
          registeredToolsMap.set(evalResult.tool.name, evalResult.tool);
        }
      }
    }

    const controllersToAbort = [];
    const toRegister = [];
    let nativeChanged = false;

    for (const record of Array.from(trackedNativeRegistrations)) {
      if (record.userSignal && record.userSignal.aborted) {
        if (record.controller) controllersToAbort.push(record.controller);
        cleanupNativeRecord(record);
        continue;
      }

      const evalResult = evaluateTool(record.rawTool, activeOriginGroups, window.location.href);
      const isBlocked = evalResult.action === 'blocked' || !evalResult.tool;
      const nextTool = isBlocked ? null : evalResult.tool;
      const nextSignature = computeToolSignature(nextTool);

      if (nextSignature === record.signature) {
        if (record.registeredTool) commitNativeRecord(record, record.registeredTool, false);
        continue;
      }

      nativeChanged = true;
      notifyAudit(evalResult.logs);
      if (record.controller) controllersToAbort.push(record.controller);
      record.controller = null;
      record.registeredTool = null;

      if (isBlocked) {
        record.signature = null;
      } else {
        toRegister.push({ record, nextTool, nextSignature });
      }
    }

    // Pass 1: abort all changed/blocked controllers first to avoid transient rename collisions in Blink.
    for (const controller of controllersToAbort) {
      try {
        controller.abort(INTERNAL_ABORT_REASON);
      } catch {
        /* ignore */
      }
    }

    // Pass 2: re-register all changed allowed/modified records with fresh AbortControllers.
    const pass2Promises = [];
    for (const { record, nextTool, nextSignature } of toRegister) {
      if (
        (record.userSignal && record.userSignal.aborted) ||
        !trackedNativeRegistrations.has(record)
      ) {
        continue;
      }
      pass2Promises.push(registerNativeRecord(record, nextTool, nextSignature, false));
    }

    if (nativeChanged) {
      if (pass2Promises.length > 0) {
        Promise.all(pass2Promises).then(notifyToolChangeEvent);
      } else {
        notifyToolChangeEvent();
      }
    }
  }

  function syncConfiguration(newOriginGroups) {
    rulesLoaded = true;
    if (!Array.isArray(newOriginGroups)) {
      syncNativeInterception();
      return;
    }
    activeOriginGroups = newOriginGroups;
    try {
      sessionStorage.setItem('__WEBMCP_RULES_CACHE__', JSON.stringify(newOriginGroups));
    } catch {
      /* ignore */
    }

    syncNativeInterception();
    flushQueuedRegistrations();
    const desiredInjected = buildDesiredInjectedMap();
    abortStaleInjectedTools(desiredInjected, resolveInjectedHost(), true);
    reEvaluateRegisteredTools();
    applyInjectedTools(desiredInjected);
  }

  function checkSynchronousAutomationConfig() {
    if (window.__WEBMCP_OVERRIDE_CONFIG__ && Array.isArray(window.__WEBMCP_OVERRIDE_CONFIG__)) {
      syncConfiguration(window.__WEBMCP_OVERRIDE_CONFIG__);
    }

    try {
      const urlParams = new URLSearchParams(window.location.search);
      const encodedRules = urlParams.get('webmcp_rules');
      if (encodedRules) {
        const decoded = JSON.parse(atob(encodedRules));
        if (Array.isArray(decoded)) {
          syncConfiguration(decoded);
        }
      }
    } catch {
      /* ignore */
    }
  }

  window.addEventListener('message', (event) => {
    if (event.data && event.data.type === 'WEBMCP_SET_OVERRIDE_RULES') {
      if (Array.isArray(event.data.originGroups)) {
        syncConfiguration(event.data.originGroups);
      }
    }
  });

  window.addEventListener('__WEBMCP_STORAGE_UPDATE__', (event) => {
    if (event.detail && Array.isArray(event.detail.originGroups)) {
      syncConfiguration(event.detail.originGroups);
    }
  });

  checkSynchronousAutomationConfig();

  // --- Core WebMCP Registry Interceptor ---
  function resolveInjectedHost() {
    const candidates = [
      nativeModelContext,
      unwrapProxy(safeGetHostProperty(document, 'modelContext')),
      unwrapProxy(safeGetHostProperty(window.navigator, 'modelContext')),
    ];
    for (const host of candidates) {
      const fn = resolveRegisterMethod(host, 'registerTool');
      if (fn) {
        return { host, fn };
      }
    }
    return null;
  }

  function buildDesiredInjectedMap() {
    const injected = getInjectedTools(activeOriginGroups, window.location.href);
    const desiredByName = new Map();
    injected.forEach((tool) => {
      desiredByName.set(tool.name, {
        tool,
        signature: injectedToolSignatures.get(tool) || '',
      });
    });
    return desiredByName;
  }

  function abortStaleInjectedTools(desiredByName, targetHost, retryFailed = false) {
    if (!targetHost) return;
    const hostInjectedMap = injectedToolsByHost.get(targetHost.host);
    if (!hostInjectedMap) return;
    for (const [name, entry] of Array.from(hostInjectedMap.entries())) {
      const desired = desiredByName.get(name);
      if (!desired || desired.signature !== entry.signature || (retryFailed && entry.failed)) {
        try {
          entry.controller.abort();
        } catch {
          /* ignore */
        }
        hostInjectedMap.delete(name);
      }
    }
  }

  function applyInjectedTools(precomputedDesired) {
    const desiredByName =
      precomputedDesired instanceof Map ? precomputedDesired : buildDesiredInjectedMap();

    let changedCount = 0;
    for (const [name, existingTool] of registeredToolsMap.entries()) {
      if (existingTool && existingTool.__isInjected && !desiredByName.has(name)) {
        registeredToolsMap.delete(name);
        changedCount++;
      }
    }

    const pendingNativeRegistrations = [];
    const targetHost = resolveInjectedHost();
    if (targetHost) {
      let hostInjectedMap = injectedToolsByHost.get(targetHost.host);
      if (!hostInjectedMap) {
        hostInjectedMap = new Map();
        injectedToolsByHost.set(targetHost.host, hostInjectedMap);
      }

      abortStaleInjectedTools(desiredByName, targetHost);

      for (const [name, { tool, signature }] of desiredByName.entries()) {
        if (!hostInjectedMap.has(name)) {
          const controller = new AbortController();
          const entry = { controller, signature, pending: null };
          hostInjectedMap.set(name, entry);
          const cleanTool = {
            name: String(tool.name),
            description: String(tool.description || ''),
            inputSchema: tool.inputSchema || { type: 'object' },
            execute: tool.execute || tool.handler || (async () => {}),
          };
          try {
            const regResult = targetHost.fn.call(targetHost.host, cleanTool, {
              signal: controller.signal,
            });
            if (regResult && typeof regResult.then === 'function') {
              const settled = regResult.then(undefined, (e) => {
                console.error('[WebMCP Interceptor] Error registering injected tool natively:', e);
                if (hostInjectedMap.get(name) === entry) {
                  entry.failed = true;
                }
              });
              entry.pending = settled;
              settled.then(() => {
                if (entry.pending === settled) entry.pending = null;
              });
            }
          } catch (e) {
            console.error('[WebMCP Interceptor] Error registering injected tool natively:', e);
            if (hostInjectedMap.get(name) === entry) {
              entry.failed = true;
            }
          }
        }
      }

      for (const entry of hostInjectedMap.values()) {
        if (entry.pending) {
          pendingNativeRegistrations.push(entry.pending);
        }
      }
    }

    for (const [name, { tool, signature }] of desiredByName.entries()) {
      const prev = registeredToolsMap.get(name);
      if (!prev) {
        registeredToolsMap.set(name, tool);
        changedCount++;

        notifyAudit([
          {
            actionTaken: 'injected',
            originalToolName: tool.name,
            finalToolName: tool.name,
            groupId: tool.groupId,
            ruleId: tool.ruleId,
          },
        ]);
      } else {
        if (injectedToolSignatures.get(prev) !== signature) {
          changedCount++;
        }
        registeredToolsMap.set(name, tool);
      }
    }

    if (changedCount > 0) {
      notifyToolChangeEvent();
    }

    return pendingNativeRegistrations;
  }

  // Multi-stage deferred injection to run post-page initialization
  applyInjectedTools();
  document.addEventListener('DOMContentLoaded', applyInjectedTools);
  window.addEventListener('load', applyInjectedTools);

  function processAndRegisterTool(toolInput) {
    const normalized = normalizeToolInput(toolInput);
    if (!normalized) return false;

    if (Array.isArray(normalized)) {
      return normalized.map((t) => processAndRegisterTool(t)).filter(Boolean);
    }

    const evalResult = evaluateTool(normalized, activeOriginGroups, window.location.href);
    notifyAudit(evalResult.logs);

    if (evalResult.action === 'blocked' || !evalResult.tool) {
      return false;
    }

    registeredToolsMap.set(evalResult.tool.name, evalResult.tool);

    if (normalized.name && normalized.name !== evalResult.tool.name) {
      toolAliases.set(normalized.name, evalResult.tool);
    }

    notifyToolChangeEvent();
    return evalResult.tool;
  }

  function registerSingleTool(arg1, arg2) {
    const normalized = normalizeToolInput(arg1, arg2);
    if (!normalized) return false;

    if (Array.isArray(normalized)) {
      return normalized.map((t) => processAndRegisterTool(t)).filter(Boolean);
    }

    return processAndRegisterTool(normalized);
  }

  // Create Intercepting Proxy Interface wrapper around any object
  function createInterceptorProxy(targetObj) {
    const actualTarget = targetObj || {};
    const isNativeTarget = isNativeModelContext(actualTarget);
    const methodCache = new Map();
    const boundMethodCache = new WeakMap();

    function getCachedMethod(prop, factory, length) {
      if (!methodCache.has(prop)) {
        const rawFn = factory();
        const fn = isNativeTarget ? markAsNative(rawFn, prop, length) : rawFn;
        methodCache.set(prop, fn);
      }
      return methodCache.get(prop);
    }

    function isInheritedMethod(target, prop, val) {
      let proto = Object.getPrototypeOf(target);
      while (proto && proto !== objectProto) {
        const desc = Object.getOwnPropertyDescriptor(proto, prop);
        if (desc) {
          return 'value' in desc && desc.value === val;
        }
        proto = Object.getPrototypeOf(proto);
      }
      return false;
    }

    function forwardProperty(target, prop, receiver) {
      const val = Reflect.get(target, prop, isNativeTarget ? target : receiver);
      if (
        isNativeTarget &&
        typeof val === 'function' &&
        prop !== 'constructor' &&
        !Object.hasOwn(target, prop) &&
        isInheritedMethod(target, prop, val)
      ) {
        let bound = boundMethodCache.get(val);
        if (!bound) {
          const str = getNativeString(val);
          bound = markAsNative(
            val.bind(target),
            val.name,
            val.length,
            str !== undefined ? str : origToStringCall(val),
          );
          boundMethodCache.set(val, bound);
        }
        return bound;
      }
      return val;
    }

    const proxy = new Proxy(actualTarget, {
      get(target, prop, receiver) {
        if (isNativeTarget && !shouldInterceptNativeModelContext()) {
          return forwardProperty(target, prop, receiver);
        }
        if (
          prop === 'registerTool' &&
          isNativeTarget &&
          origModelContextRegisterTool &&
          nativeRegisterToolPatched &&
          !Object.hasOwn(target, 'registerTool')
        ) {
          return modelContextProto.registerTool;
        }
        if (prop === 'registerTool' || prop === 'addTool' || prop === 'register') {
          const expectedLen =
            prop === 'registerTool' && origModelContextRegisterTool
              ? origModelContextRegisterTool.length
              : 1;
          return getCachedMethod(
            prop,
            () =>
              (...args) =>
                handleRegisterCall(target, prop, args),
            expectedLen,
          );
        }
        if (prop === 'provideTools') {
          return getCachedMethod(prop, () => (toolsArray) => {
            const processed = registerSingleTool(toolsArray);
            if (typeof target[prop] === 'function') {
              try {
                return target[prop].call(target, processed || []);
              } catch {
                /* ignore */
              }
            }
            return processed || [];
          });
        }
        if (prop === 'getTools') {
          if (isNativeTarget) {
            const expectedLen = origModelContextGetTools ? origModelContextGetTools.length : 0;
            return getCachedMethod(
              prop,
              () => async () => {
                const pending = applyInjectedTools();
                if (pending.length) {
                  await Promise.all(pending);
                }
                if (origModelContextGetTools) {
                  return origModelContextGetTools.call(target);
                }
                return Array.from(registeredToolsMap.values());
              },
              expectedLen,
            );
          }
          return getCachedMethod(prop, () => () => {
            applyInjectedTools();
            return Array.from(registeredToolsMap.values());
          });
        }
        if (prop === 'executeTool') {
          return getCachedMethod(prop, () => async (toolObj, inputArgs) => {
            const toolName = typeof toolObj === 'string' ? toolObj : toolObj && toolObj.name;
            const tool = registeredToolsMap.get(toolName) || toolAliases.get(toolName);
            if (tool) {
              const fn = tool.execute || tool.handler || tool.call;
              if (typeof fn === 'function') {
                return fn(inputArgs);
              }
            }
            throw new Error(`Tool "${toolName}" not found or not executable`);
          });
        }
        if (prop === 'tools') {
          applyInjectedTools();
          return Array.from(registeredToolsMap.values());
        }
        if (prop === 'ontoolchange') {
          return onToolChangeHandler;
        }
        return forwardProperty(target, prop, receiver);
      },
      set(target, prop, value, receiver) {
        if (isNativeTarget && !shouldInterceptNativeModelContext()) {
          return Reflect.set(target, prop, value, target);
        }
        if (prop === 'ontoolchange') {
          onToolChangeHandler = value;
          return true;
        }
        if (prop === 'tools' && Array.isArray(value)) {
          const injectedTools = Array.from(registeredToolsMap.values()).filter(
            (t) => t.__isInjected,
          );
          registeredToolsMap.clear();
          toolAliases.clear();
          injectedTools.forEach((t) => registeredToolsMap.set(t.name, t));

          value.forEach((t) => registerSingleTool(t));
          applyInjectedTools();
          return true;
        }
        const useTargetReceiver = isNativeTarget;
        return Reflect.set(target, prop, value, useTargetReceiver ? target : receiver);
      },
    });
    proxyToTarget.set(proxy, actualTarget);
    return proxy;
  }

  // Getter/Setter Trap definition for global objects
  function bindGlobalPropertyTrap(hostObj, propName) {
    if (!hostObj) return;

    const targetVal = safeGetHostProperty(hostObj, propName);
    let currentVal = createInterceptorProxy(targetVal);

    try {
      Object.defineProperty(hostObj, propName, {
        get() {
          if (
            isNativeModelContext(targetVal) &&
            unwrapProxy(currentVal) === targetVal &&
            !shouldInterceptNativeModelContext()
          ) {
            return targetVal;
          }
          return currentVal;
        },
        set(newVal) {
          if (newVal && typeof newVal === 'object') {
            if (proxyToTarget.has(newVal)) {
              currentVal = newVal;
              return;
            }
            currentVal = createInterceptorProxy(newVal);
          } else {
            currentVal = newVal;
          }
        },
        configurable: true,
        enumerable: true,
      });
    } catch {
      hostObj[propName] = currentVal;
    }
  }

  // Bind traps across standard WebMCP global targets.
  // Skip Document.prototype / Navigator.prototype (trapping them would replace Blink's native
  // getters with a stub) and leave an absent document/navigator.modelContext untrapped when the
  // other host is native so `'modelContext' in host` stays accurate (trade-off: a later polyfill
  // on the absent host is not proxied).
  if (!nativeModelContext || nativeDocModelContext) {
    bindGlobalPropertyTrap(document, 'modelContext');
  }
  if (!nativeModelContext || nativeNavModelContext) {
    bindGlobalPropertyTrap(window.navigator, 'modelContext');
  }
  bindGlobalPropertyTrap(window.navigator, 'clientTools');
  bindGlobalPropertyTrap(window, 'modelContext');
  bindGlobalPropertyTrap(window, 'webmcp');

  if (window.navigator.ai) {
    bindGlobalPropertyTrap(window.navigator.ai, 'tools');
  }

  // Expose intercepted tools getter on native C++ ModelContext prototype (registerTool is
  // conditionally patched/restored by syncNativeInterception).
  if (modelContextProto) {
    try {
      Object.defineProperty(modelContextProto, 'tools', {
        get() {
          applyInjectedTools();
          return Array.from(registeredToolsMap.values());
        },
        configurable: true,
        enumerable: true,
      });
    } catch {
      /* ignore */
    }
  }

  // Intercept CustomEvent registrations
  const originalDispatchEvent = EventTarget.prototype.dispatchEvent;
  EventTarget.prototype.dispatchEvent = function (event) {
    if (event && event.type) {
      const typeLower = event.type.toLowerCase();
      if (
        typeLower === 'webmcp:register' ||
        typeLower === 'modelcontext:register' ||
        typeLower === 'registertool' ||
        typeLower === 'webmcp:registertool' ||
        typeLower === 'mcp:register'
      ) {
        if (event.detail) {
          if (!rulesLoaded) {
            queuedRegistrations.push({ type: 'event', event, thisObj: this });
            return false;
          }
          const result = registerSingleTool(event.detail);
          if (!result) {
            return false; // Blocked
          }
        }
      }
    }
    return originalDispatchEvent.apply(unwrapProxy(this), arguments);
  };

  setTimeout(() => {
    if (!rulesLoaded) {
      rulesLoaded = true;
      syncNativeInterception();
      flushQueuedRegistrations();
    }
  }, 500);
})();
