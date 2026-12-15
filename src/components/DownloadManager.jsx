import { t, useLanguage, getLanguage } from '../i18n';
import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import useDialogKeyboard from './useDialogKeyboard';
import './DownloadManager.css';
import { Download, Trash2, RefreshCw, X, Film, Folder, Play, Pause, Layers, ChevronDown, ChevronUp, ExternalLink } from './icons';

const STATUS_TEXT = {
  pending: '等待中',
  downloading: '下载中',
  completed: '已完成',
  failed: '失败',
  stopped: '已暂停',
};

const GROUP_RANK = {
  merging: 0,
  downloading: 1,
  pending: 2,
  failed: 3,
  stopped: 4,
  completed: 5,
};

const isWaitingRetry = task => task.status === 'failed' && !!task.retryAt;
const isPausedTask = task => task.status === 'stopped';
const isFailedTask = task => task.status === 'failed' && !isWaitingRetry(task);

function fmtElapsed(seconds) {
  const value = Math.max(0, Math.floor(Number(seconds) || 0));
  return value < 60 ? `${value} 秒` : value < 3600 ? `${Math.floor(value / 60)} 分 ${value % 60} 秒` : `${Math.floor(value / 3600)} 小时 ${Math.floor(value % 3600 / 60)} 分`;
}

function fmtBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = bytes;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return v.toFixed(v >= 100 || i === 0 ? 0 : 1) + ' ' + units[i];
}

function fmtSize(bytes) {
  if (!bytes || bytes <= 0) return '';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

function DownloadManager({ onNavigate, active = true }) {
  useLanguage();
  const [tasks, setTasks] = useState([]);
  const [mergeTasks, setMergeTasks] = useState([]);
  const [expandedGroups, setExpandedGroups] = useState(() => new Set());
  const [toast, setToast] = useState(null);
  const [queue, setQueue] = useState({ active: 0, queued: 0, maxConcurrent: 20 });
  const [confirmAsk, setConfirmAsk] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [mergingId, setMergingId] = useState('');
  const [playMode, setPlayMode] = useState('browser'); // 'browser' | 'builtin'
  const [nowTick, setNowTick] = useState(() => Date.now());
  const toastTimerRef = useRef(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  const requests = useRef({ tasks: 0, queue: 0, merges: 0 });
  const refreshInFlightRef = useRef(false);
  const liveProgressRef = useRef(new Map());
  const downloadTimerRef = useRef(new Map());

  const showToast = useCallback((text, type = 'success') => {
    setToast({ text, type });
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), 3200);
  }, []);

  useEffect(() => () => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
  }, []);

  const refresh = useCallback(async (verifyFiles = false) => {
    const request = ++requests.current.tasks;
    refreshInFlightRef.current = true;
    try {
      const list = await window.electronAPI.getDownloadTasks({ verifyFiles });
      if (!activeRef.current || request !== requests.current.tasks) return;
      if (!Array.isArray(list)) throw new Error('下载任务读取失败，请重试');
      const now = Date.now();
      const live = liveProgressRef.current;
      const merged = list.map((task) => {
        const recent = live.get(task.id);
        if (recent && task.status === 'downloading' && (now - recent.ts) < 2500) {
          const betterProgress = Math.max(Number(task.progress) || 0, Number(recent.progress) || 0);
          const betterReceived = Math.max(Number(task.receivedBytes) || 0, Number(recent.receivedBytes) || 0);
          const betterTotal = Math.max(Number(task.totalBytes) || 0, Number(recent.totalBytes) || 0);
          return { ...task, progress: betterProgress, receivedBytes: betterReceived, totalBytes: betterTotal };
        }
        return task;
      });
      setTasks(merged);
      setLoadError('');
    } catch (error) {
      if (activeRef.current && request === requests.current.tasks) setLoadError(error.message || '下载任务读取失败，请重试');
    } finally {
      if (request === requests.current.tasks) refreshInFlightRef.current = false;
    }
  }, []);

  const loadQueue = useCallback(async () => {
    const request = ++requests.current.queue;
    try {
      const q = await window.electronAPI.getQueueStatus();
      if (q && activeRef.current && request === requests.current.queue) setQueue(q);
    } catch (_) {}
  }, []);

  const loadMergeTasks = useCallback(async () => {
    const request = ++requests.current.merges;
    try {
      const list = (await window.electronAPI.getMergeTasks()) || [];
      if (activeRef.current && request === requests.current.merges) setMergeTasks(list);
    } catch (_) {}
  }, []);

  useEffect(() => {
    if (!active) return;
    window.electronAPI.getSettings?.().then((s) => {
      if (activeRef.current) setPlayMode(s?.downloaded_play_mode === 'builtin' ? 'builtin' : 'browser');
    }).catch(() => {});
    refresh();
    const verifyTimer = setTimeout(() => { refresh(true); }, 1000);
    loadQueue();
    loadMergeTasks();

    const patches = new Map();
    let batchTimer = null, fullRefresh = false, queueDirty = false;
    const schedule = () => {
      if (batchTimer !== null) return;
      batchTimer = setTimeout(() => {
        batchTimer = null;
        if (patches.size) {
          const updates = new Map(patches);
          setTasks(previous => previous.map(task => updates.has(task.id) ? { ...task, ...updates.get(task.id) } : task));
        }
        if (fullRefresh) refresh();
        if (queueDirty) loadQueue();
        patches.clear();
        fullRefresh = queueDirty = false;
      }, 200);
    };
    const patchTask = (data, status) => {
      if (!data?.id) return;
      const merged = { ...patches.get(data.id), ...data, status };
      patches.set(data.id, merged);
      if (status === 'downloading') {
        liveProgressRef.current.set(data.id, {
          progress: merged.progress,
          receivedBytes: merged.receivedBytes,
          totalBytes: merged.totalBytes,
          ts: Date.now(),
        });
      } else {
        liveProgressRef.current.delete(data.id);
      }
      schedule();
    };

    let mergePatches = new Map(), mergeTimer = null, lastMergeFlush = 0;
    const flushMergeProgress = () => {
      mergeTimer = null;
      if (!mergePatches.size) return;
      lastMergeFlush = Date.now();
      const updates = mergePatches;
      mergePatches = new Map();
      setMergeTasks(prev => prev.map(item => (updates.has(item.id) ? { ...item, ...updates.get(item.id) } : item)));
    };

    const cleanups = [
      window.electronAPI.onDownloadProgress((data) => patchTask(data, 'downloading')),
      window.electronAPI.onDownloadTaskAdded(() => { fullRefresh = true; schedule(); }),
      window.electronAPI.onDownloadCompleted((data) => patchTask({ ...data, progress: 100 }, 'completed')),
      window.electronAPI.onDownloadFailed((data) => patchTask(data, 'failed')),
      window.electronAPI.onDownloadStopped((data) => patchTask(data, 'stopped')),
      window.electronAPI.onDownloadQueueChanged(() => { fullRefresh = queueDirty = true; schedule(); }),
      window.electronAPI.onMergeTaskAdded(() => loadMergeTasks()),
      window.electronAPI.onMergeProgress((data) => {
        mergePatches.set(data.id, { ...(mergePatches.get(data.id) || {}), ...data });
        const elapsed = Date.now() - lastMergeFlush;
        if (elapsed >= 200) {
          clearTimeout(mergeTimer);
          flushMergeProgress();
        } else if (!mergeTimer) {
          mergeTimer = setTimeout(flushMergeProgress, 200 - elapsed);
        }
      }),
      window.electronAPI.onMergeCompleted((data) => {
        loadMergeTasks();
        refresh();
        if (data?.cleanupWarning) showToast(data.cleanupWarning, 'error');
      }),
      window.electronAPI.onMergeFailed(() => {
        loadMergeTasks();
      }),
    ];

    const pollTimer = setInterval(() => {
      if (!refreshInFlightRef.current) refresh();
    }, 10000);

    return () => {
      clearTimeout(verifyTimer);
      clearTimeout(batchTimer);
      clearTimeout(mergeTimer);
      clearInterval(pollTimer);
      cleanups.forEach((off) => { if (typeof off === 'function') off(); });
    };
  }, [active, refresh, loadQueue, loadMergeTasks, showToast]);

  useDialogKeyboard(active && !!confirmAsk, () => setConfirmAsk(null), '.player-confirm');

  // 按剧集分组聚合下载任务与合并任务
  const seriesGroups = useMemo(() => {
    const map = new Map();
    const ensure = (sid, title, cover, startTime) => {
      const key = String(sid);
      let group = map.get(key);
      if (!group) {
        group = {
          seriesId: key,
          title: title || '未命名短剧',
          cover: cover || '',
          tasks: [],
          merges: [],
          latestTime: startTime || 0,
        };
        map.set(key, group);
      }
      if (!group.cover && cover) group.cover = cover;
      if (group.title === '未命名短剧' && title) group.title = title;
      if ((startTime || 0) > group.latestTime) group.latestTime = startTime || 0;
      return group;
    };

    for (const task of tasks) {
      const sid = task.hongguoInfo?.series_id != null ? String(task.hongguoInfo.series_id) : `task:${task.id}`;
      const title = task.hongguoInfo?.series_title || task.videoInfo?.author || task.title || task.filename || '未命名短剧';
      const cover = task.videoInfo?.cover || '';
      const group = ensure(sid, title, cover, task.startTime || 0);
      group.tasks.push(task);
    }

    for (const merge of mergeTasks) {
      const sid = String(merge.seriesId || `merge:${merge.id}`);
      const group = ensure(sid, merge.seriesTitle || '未命名短剧', merge.cover || '', merge.startTime || 0);
      group.merges.push(merge);
    }

    const groups = [...map.values()].map((group) => {
      group.tasks.sort((a, b) => (Number(a.hongguoInfo?.vid_index) || 0) - (Number(b.hongguoInfo?.vid_index) || 0) || (a.startTime || 0) - (b.startTime || 0));
      group.merges.sort((a, b) => (b.startTime || 0) - (a.startTime || 0));
      const latestMerge = group.merges[0] || null;
      const total = group.tasks.length;
      const seriesTotal = group.tasks.reduce((max, task) => Math.max(
        max,
        Number(task.seriesTotalEpisodes) || 0,
        Number(task.batchInfo?.totalCount) || 0,
      ), 0);
      const expectedTotal = Math.max(total, seriesTotal);
      let completed = 0, downloading = 0, pending = 0, failed = 0, stopped = 0, waitingRetry = 0, progressSum = 0;
      for (const task of group.tasks) {
        if (task.status === 'completed') { completed++; progressSum += 100; }
        else if (task.status === 'downloading') { downloading++; progressSum += (Number(task.progress) || 0); }
        else if (task.status === 'pending') { pending++; }
        else if (isWaitingRetry(task)) { waitingRetry++; }
        else if (task.status === 'failed') { failed++; }
        else if (task.status === 'stopped') { stopped++; }
      }
      const allWatchOnly = group.tasks.length > 0 && group.tasks.every(task => String(task.batchId || '').startsWith('watch_'));
      const hasKnownFullTotal = seriesTotal > 0 || (!allWatchOnly && total > 0);
      const isFullSeriesDownloaded = hasKnownFullTotal && expectedTotal > 0 && completed >= expectedTotal && downloading === 0 && pending === 0 && failed === 0 && stopped === 0 && waitingRetry === 0;
      const overallPct = total > 0 ? Math.round(progressSum / total) : (latestMerge?.status === 'completed' ? 100 : (latestMerge?.progress || 0));
      let status = 'completed';
      let statusLabel = '已完成';
      if (latestMerge?.status === 'running') {
        status = 'merging';
        statusLabel = latestMerge.stageText || '合并中';
      } else if (downloading > 0) {
        status = 'downloading';
        statusLabel = '下载中';
      } else if (pending > 0 || waitingRetry > 0) {
        status = 'pending';
        statusLabel = waitingRetry > 0 ? '等待重试' : '排队中';
      } else if (failed > 0) {
        status = 'failed';
        statusLabel = `失败 ${failed} 集`;
      } else if (stopped > 0) {
        status = 'stopped';
        statusLabel = '已暂停';
      } else if (latestMerge?.status === 'completed') {
        status = 'completed';
        statusLabel = '已合并完成';
      } else if (latestMerge?.status === 'failed') {
        status = 'failed';
        statusLabel = '合并失败';
      } else if (isFullSeriesDownloaded) {
        status = 'completed';
        statusLabel = '全集已下载';
      } else if (total > 0 && completed === total) {
        status = 'completed';
        statusLabel = '部分已下载';
      }
      const rank = GROUP_RANK[status] ?? 99;
      return {
        ...group,
        latestMerge,
        total,
        expectedTotal,
        isFullSeriesDownloaded,
        completed,
        downloading,
        pending,
        waitingRetry,
        failed,
        stopped,
        progressSum,
        overallPct,
        status,
        statusLabel,
        rank,
      };
    });

    groups.sort((a, b) => a.rank - b.rank || b.latestTime - a.latestTime || a.title.localeCompare(b.title, 'zh-CN', { numeric: true }));
    return groups;
  }, [tasks, mergeTasks]);

  const hasActiveDownloadGroup = useMemo(
    () => seriesGroups.some((g) => g.downloading > 0 || g.pending > 0 || g.waitingRetry > 0),
    [seriesGroups]
  );

  useEffect(() => {
    const timers = downloadTimerRef.current;
    const activeIds = new Set();
    const now = Date.now();
    for (const group of seriesGroups) {
      const isDownloading = group.downloading > 0 || group.pending > 0 || group.waitingRetry > 0;
      if (!isDownloading) continue;
      activeIds.add(group.seriesId);
      const existing = timers.get(group.seriesId);
      if (!existing) {
        timers.set(group.seriesId, { startedAt: now, baseProgress: group.progressSum || 0 });
      } else if ((group.progressSum || 0) < existing.baseProgress) {
        // Progress reset (e.g. retried or requeued): keep elapsed anchor but lower baseProgress so ETA stays accurate.
        existing.baseProgress = group.progressSum || 0;
      }
    }
    for (const key of [...timers.keys()]) {
      if (!activeIds.has(key)) timers.delete(key);
    }
  }, [seriesGroups]);

  useEffect(() => {
    if (!active || !hasActiveDownloadGroup) return;
    setNowTick(Date.now());
    const id = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active, hasActiveDownloadGroup]);

  const toggleExpand = (seriesId) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(seriesId)) next.delete(seriesId);
      else next.add(seriesId);
      return next;
    });
  };

  const pauseAll = async () => {
    setTasks(prev => prev.map(task => (
      ['pending', 'downloading'].includes(task.status) || isWaitingRetry(task)
        ? { ...task, status: 'stopped', error: '' }
        : task
    )));
    liveProgressRef.current.clear();
    try {
      const r = await window.electronAPI.pauseAll();
      if (!r?.success) throw new Error(r?.error || '暂停失败');
      loadQueue();
      showToast('已暂停全部下载');
    } catch (e) {
      await refresh();
      showToast(e.message || '暂停失败', 'error');
    }
  };

  const resumeAll = async () => {
    setTasks(prev => prev.map(task => (
      task.status === 'stopped' || task.status === 'failed'
        ? { ...task, status: 'pending', progress: 0, receivedBytes: 0, totalBytes: 0, error: '' }
        : task
    )));
    try {
      const r = await window.electronAPI.resumeAll();
      if (!r?.success) throw new Error(r?.error || '恢复失败');
      loadQueue();
      showToast('已开始全部下载');
    } catch (e) {
      await refresh();
      showToast(e.message || '恢复失败', 'error');
    }
  };

  const retryTasksList = async (ids, label = '失败项', actionType = 'retry') => {
    if (!ids.length) return;
    const idSet = new Set(ids);
    setTasks(prev => prev.map(task => (
      idSet.has(task.id)
        ? { ...task, status: 'pending', progress: 0, receivedBytes: 0, totalBytes: 0, error: '' }
        : task
    )));
    try {
      const r = await window.electronAPI.retryTasks(ids);
      if (!r?.success) throw new Error(r?.error || (actionType === 'resume' ? '继续下载失败' : '重试失败'));
      loadQueue();
      showToast(actionType === 'resume' ? `已继续下载 ${ids.length} 个${label}` : `已重新排队 ${ids.length} 个${label}`);
    } catch (e) {
      await refresh();
      showToast(e.message || (actionType === 'resume' ? '继续下载失败' : '重试失败'), 'error');
    }
  };

  const stopGroupTasks = async (group) => {
    const activeTasks = group.tasks.filter(task => task.status === 'downloading' || task.status === 'pending' || isWaitingRetry(task));
    if (!activeTasks.length) return;
    const ids = activeTasks.map(task => task.id);
    const idSet = new Set(ids);
    setTasks(prev => prev.map(task => (
      idSet.has(task.id) ? { ...task, status: 'stopped', error: '' } : task
    )));
    for (const id of ids) liveProgressRef.current.delete(id);
    try {
      if (ids.length > 1 && typeof window.electronAPI.stopTasks === 'function') {
        const r = await window.electronAPI.stopTasks(ids);
        if (r && !r.success) throw new Error(r.error || '暂停失败');
      } else {
        await Promise.all(ids.map(id => window.electronAPI.stopDownload(id)));
      }
      loadQueue();
      showToast(`已暂停《${group.title}》的下载`);
    } catch (e) {
      await refresh();
      showToast(e.message || '暂停失败', 'error');
    }
  };

  const triggerManualMerge = async (group) => {
    if (mergingId) return;
    setMergingId(group.seriesId);
    try {
      const res = await window.electronAPI.mergeSeries(group.seriesId, '', { compatible: false, notify: true });
      if (!res?.success) throw new Error(res?.error || '启动合并失败');
      showToast(`已开始合并《${group.title}》全部 ${res.count} 集`);
      await loadMergeTasks();
    } catch (e) {
      showToast(e.message || '启动合并失败', 'error');
    } finally {
      setMergingId('');
    }
  };

  const cancelMerge = async (id) => {
    try {
      const res = await window.electronAPI.cancelMerge(id);
      if (!res?.success) throw new Error(res?.error || '取消合并失败');
      showToast('已取消合并');
      await loadMergeTasks();
    } catch (e) { showToast(e.message || '取消合并失败', 'error'); }
  };

  const resolveGroupPlayableFile = (group) => {
    if (group.latestMerge?.status === 'completed' && group.latestMerge.output) {
      return { filePath: group.latestMerge.output, isMerged: true };
    }
    const completedEp = group.tasks.find(item => item.status === 'completed' && item.savePath);
    if (completedEp) return { filePath: completedEp.savePath, isMerged: false };
    return null;
  };

  const playGroup = async (group, mode = playMode) => {
    try {
      if (mode === 'browser') {
        const target = resolveGroupPlayableFile(group);
        if (!target) {
          showToast('暂无可播放的本地视频文件', 'error');
          return;
        }
        const res = await window.electronAPI.playDownloadedInBrowser({
          filePath: target.filePath,
          title: group.title,
        });
        if (!res?.success) throw new Error(res?.error || '打开系统默认播放器失败');
        showToast(`已用系统默认播放器打开《${group.title}》`);
      } else {
        const payload = { seriesId: group.seriesId, resume: true };
        let res = await window.electronAPI.playSeries(payload);
        if (!res?.success && res?.code === 'SERIES_NOT_FOUND' && window.electronAPI.searchResolve) {
          const resolved = await window.electronAPI.searchResolve(group.seriesId);
          if (resolved?.success) res = await window.electronAPI.playSeries(payload);
        }
        if (!res?.success) throw new Error(res?.error || '打开内置播放器失败');
      }
    } catch (e) {
      showToast(e.message || '播放失败', 'error');
    }
  };

  const openGroupFolder = async (group) => {
    try {
      if (group.latestMerge?.status === 'completed' && group.latestMerge.output) {
        const res = await window.electronAPI.showInFolder(group.latestMerge.output);
        if (res && !res.success) showToast(res.error || '打开文件夹失败', 'error');
        return;
      }
      const anyTask = group.tasks.find(item => item.status === 'completed') || group.tasks[0];
      if (anyTask) {
        const res = await window.electronAPI.openFolder(anyTask.id);
        if (res && !res.success) showToast(res.error || '打开文件夹失败', 'error');
      }
    } catch (e) { showToast(e.message || '打开文件夹失败', 'error'); }
  };

  const parentDirOf = (filePath) => {
    if (typeof filePath !== 'string' || !filePath) return '';
    const idx = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
    return idx > 0 ? filePath.slice(0, idx) : '';
  };

  const askDeleteGroup = (group) => {
    const withFile = group.tasks.filter(item => item.status === 'completed').length;
    const taskBytes = group.tasks.reduce((sum, item) => sum + (item.totalBytes || item.receivedBytes || 0), 0);
    const mergeBytes = group.merges.reduce((sum, item) => sum + (Number(item.outputBytes) || 0), 0);
    const estBytes = taskBytes + mergeBytes;
    const folderCandidates = [...new Set([
      ...group.tasks.map(item => item.customDir || parentDirOf(item.savePath)),
      ...group.merges.map(item => parentDirOf(item.output)),
    ].filter(Boolean))];
    setConfirmAsk({
      title: `删除《${group.title}》`,
      count: group.tasks.length,
      withFile,
      estBytes,
      hasMerges: group.merges.length > 0,
      _del: true,
      onOk: async (deleteFiles) => {
        try {
          if (group.tasks.length > 0) {
            const ids = group.tasks.map(item => item.id);
            let r = await window.electronAPI.deleteTasksWithFiles(ids, deleteFiles);
            if (!r?.success && deleteFiles) {
              // If local files/folder are already missing or failed to unlink, skip file deletion and still remove records.
              const fallback = await window.electronAPI.deleteTasksWithFiles(ids, false);
              if (fallback?.success) r = fallback;
            }
            if (!r?.success) throw new Error(r?.error || '删除任务失败');
          }
          for (const merge of group.merges) {
            if (merge.status !== 'running') {
              await window.electronAPI.deleteMergeTask(merge.id, { deleteFiles }).catch(() => {});
            }
          }
          if (deleteFiles && folderCandidates.length > 0) {
            await window.electronAPI.deleteSeriesDownloadFolder?.({
              seriesId: group.seriesId,
              paths: folderCandidates,
            }).catch(() => {});
          }
          await Promise.all([refresh(), loadMergeTasks(), loadQueue()]);
          showToast(deleteFiles ? `已删除《${group.title}》的任务和本地文件` : `已移除《${group.title}》的记录`);
        } catch (e) { showToast(e.message || '删除失败', 'error'); }
      },
    });
  };

  const handleConcurrencyChange = async (nextLimit) => {
    const clamped = Math.max(1, Math.min(20, parseInt(nextLimit, 10) || 20));
    setQueue((prev) => ({ ...prev, maxConcurrent: clamped }));
    try {
      const r = await window.electronAPI.setMaxConcurrent?.(clamped);
      if (r && !r.success) throw new Error(r.error || '并发线程数调整失败');
      if (r && Number.isFinite(r.maxConcurrent)) {
        setQueue((prev) => ({ ...prev, maxConcurrent: r.maxConcurrent, active: r.active ?? prev.active, queued: r.queued ?? prev.queued }));
      }
      showToast(`已切换为 ${clamped} 并发线程，正在实时生效`);
    } catch (e) {
      loadQueue();
      showToast(e.message || '并发线程数调整失败', 'error');
    }
  };

  const allFailedIds = useMemo(() => tasks.filter(isFailedTask).map(item => item.id), [tasks]);
  const activeGroupCount = seriesGroups.filter(g => ['downloading', 'pending', 'merging'].includes(g.status)).length;
  const completedGroupCount = seriesGroups.filter(g => g.status === 'completed').length;
  const failedGroupCount = seriesGroups.filter(g => g.status === 'failed').length;
  const hasRunning = tasks.some(item => item.status === 'downloading' || item.status === 'pending' || isWaitingRetry(item));
  const hasResumable = tasks.some(item => item.status === 'stopped' || item.status === 'failed' || item.status === 'pending');

  return (
    <div className="dm-container">
      <div className="dm-header">
        <div className="dm-title">
          <Download size={22} />
          <h2>{t("下载管理")}</h2>
        </div>
        <div className="dm-stats">
          <span className="stat">{t("共 ")}{seriesGroups.length}{t(" 部剧")}</span>
          {activeGroupCount > 0 && <span className="stat stat-active">{t("进行中 ")}{activeGroupCount}</span>}
          {completedGroupCount > 0 && <span className="stat stat-done">{t("已完成 ")}{completedGroupCount}</span>}
          {failedGroupCount > 0 && <span className="stat stat-fail">{t("异常 ")}{failedGroupCount}</span>}
        </div>
      </div>

      <div className="dm-toolbar">
        <button className="btn btn-primary" disabled={!hasResumable} onClick={resumeAll}>
          <Play size={15} />{t("全部开始")}
        </button>
        <button className="btn btn-danger-solid" disabled={!hasRunning} onClick={pauseAll}>
          <Pause size={15} />{t("全部暂停")}
        </button>
        {allFailedIds.length > 0 && (
          <button className="btn btn-outline" onClick={() => retryTasksList(allFailedIds, '失败项', 'retry')}>
            <RefreshCw size={15} />{t("重试全部失败 (")}{allFailedIds.length})
          </button>
        )}
        <button
          className="btn btn-outline"
          onClick={async () => {
            const r = await window.electronAPI.rescanDownloads();
            await Promise.all([refresh(), loadMergeTasks()]);
            showToast(r && r.success
              ? (r.count > 0 ? `已从磁盘补回 ${r.count} 条下载记录` : '没有发现未登记的文件')
              : '扫描失败');
          }}
        >
          <RefreshCw size={15} />{t("扫描下载目录")}
        </button>
        <label className="dm-concurrency-picker" title={t("同时下载的并发线程数（实时生效）")}>
          <span>{t("并发线程")}</span>
          <select
            className="dm-concurrency-select"
            aria-label={t("并发线程")}
            value={queue.maxConcurrent || 20}
            onChange={(e) => handleConcurrencyChange(e.target.value)}
          >
            {Array.from({ length: 20 }, (_, i) => i + 1).map((n) => (
              <option key={n} value={n}>{n}{t(" 线程")}</option>
            ))}
          </select>
        </label>
        {onNavigate && (
          <button className="btn btn-primary dm-toolbar-end" onClick={() => onNavigate('download')}>
            <Film size={15} />{t("搜索与添加")}
          </button>
        )}
      </div>

      {queue.active > 0 && (
        <div className="dm-queue-bar">
          <span className="dm-queue-running">
            <span className="dm-queue-pulse" />{t("正在下载 ")}<b>{t(queue.active)}</b> / {t(queue.maxConcurrent)}
            {queue.queued > 0 ? <>{t(" · 队列等待 ")}<b>{t(queue.queued)}</b></> : null}
          </span>
          <span className="dm-queue-hint">{t("按剧集以所选清晰度下载，全部集数完成后可点击按钮合并为单个文件")}</span>
        </div>
      )}

      {loadError && (
        <div className="alert alert-error" role="alert">
          {t(loadError)}
          <button className="btn btn-outline btn-sm" onClick={() => refresh(true)}>{t("重新加载")}</button>
        </div>
      )}

      {seriesGroups.length === 0 ? (
        <div className="dm-empty">
          <Download size={40} />
          <p>{t("暂无下载任务")}</p>
          <p className="dm-empty-sub">{t("在发现短剧、热播推荐或搜索页面点击任意短剧的「下载」按钮，即可下载整部剧，完成后可手动合并为单个文件。")}</p>
          {onNavigate && <button className="btn btn-primary" onClick={() => onNavigate('download')}>{t("去搜索短剧")}</button>}
        </div>
      ) : (
        <div className="dm-group-list">
          {seriesGroups.map((group) => {
            const expanded = expandedGroups.has(group.seriesId);
            const merge = group.latestMerge;
            const pausedIds = group.tasks.filter(isPausedTask).map(item => item.id);
            const failedIds = group.tasks.filter(isFailedTask).map(item => item.id);
            const hasActive = group.downloading > 0 || group.pending > 0 || group.waitingRetry > 0;
            const hasMergedFile = merge?.status === 'completed' && !!merge.output;
            const canManualMerge = group.isFullSeriesDownloaded && (!merge || merge.status === 'failed' || merge.status === 'stopped');
            const currentDownloading = group.tasks.find(item => item.status === 'downloading');
            let downloadElapsed = null;
            let downloadEta = null;
            if (hasActive && merge?.status !== 'running') {
              const tracker = downloadTimerRef.current.get(group.seriesId);
              if (tracker) {
                const elapsedSec = Math.max(0, (nowTick - tracker.startedAt) / 1000);
                downloadElapsed = Math.floor(elapsedSec);
                const deltaProgress = (group.progressSum || 0) - tracker.baseProgress;
                const remainingProgress = Math.max(0, group.total * 100 - (group.progressSum || 0));
                if (remainingProgress <= 0) {
                  downloadEta = 0;
                } else if (elapsedSec >= 1 && deltaProgress > 0.5) {
                  downloadEta = Math.ceil(remainingProgress / (deltaProgress / elapsedSec));
                }
              }
            }

            return (
              <section key={group.seriesId} className={`dm-group-card dm-group-${group.status}`}>
                <div className="dm-group-main">
                  <div className="dm-group-cover">
                    {group.cover ? <img src={group.cover} alt={group.title} /> : <div className="cover-placeholder"><Film size={20} /></div>}
                  </div>
                  <div className="dm-group-body">
                    <div className="dm-group-head">
                      <h3 className="dm-group-title">《{group.title}》</h3>
                      <span className={`status-tag status-${group.status === 'merging' ? 'downloading' : group.status}`}>
                        {t(group.statusLabel)}
                      </span>
                    </div>

                    <div className="dm-group-summary">
                      {group.total > 0 && (
                        <span>{t("分集进度：")}{group.completed} / {group.expectedTotal || group.total}{t(" 集")}</span>
                      )}
                      {currentDownloading && (
                        <span>
                          · {t("正在下载第 ")}{currentDownloading.hongguoInfo?.vid_index || '?'}{t(" 集")}
                          {currentDownloading.totalBytes > 0 ? ` (${fmtBytes(currentDownloading.receivedBytes)} / ${fmtBytes(currentDownloading.totalBytes)})` : ''}
                          {group.downloading > 1 ? ` · ${t("共 ")}${group.downloading}${t(" 集并发中")}` : ''}
                        </span>
                      )}
                      {downloadElapsed !== null && (
                        <span>
                          · {t("已耗时 ")}{fmtElapsed(downloadElapsed)}
                          · {t("预计剩余 ")}{downloadEta !== null ? fmtElapsed(downloadEta) : t("计算中…")}
                        </span>
                      )}
                      {merge?.status === 'completed' && (
                        <span className="dm-group-merged-file">
                          <Layers size={13} /> {merge.outputName}{merge.outputBytes ? ` · ${fmtBytes(merge.outputBytes)}` : ''}
                        </span>
                      )}
                      {merge?.status === 'running' && (
                        <span>
                          <Layers size={13} /> {t(merge.stageText || '正在合并')} · {merge.done || 0}/{merge.total}{t(" 集")}
                          {Number.isFinite(merge.elapsedSeconds) ? ` · ${t("已耗时 ")}${fmtElapsed(merge.elapsedSeconds)}` : ''}
                          {Number.isFinite(merge.etaSeconds) ? ` · ${t("预计剩余 ")}${fmtElapsed(merge.etaSeconds)}` : ''}
                        </span>
                      )}
                      {merge?.status === 'failed' && (
                        <span className="dm-error">{t("合并失败：")}{t(merge.error)}</span>
                      )}
                    </div>

                    {(hasActive || merge?.status === 'running') && (
                      <div className="dm-progress">
                        <div className="dm-progress-bar">
                          <div className="dm-progress-fill" style={{ width: `${merge?.status === 'running' ? (merge.progress || 0) : group.overallPct}%` }} />
                        </div>
                        <span className="dm-pct">{merge?.status === 'running' ? (merge.progress || 0) : group.overallPct}%</span>
                      </div>
                    )}
                  </div>

                  <div className="dm-group-actions">
                    {hasActive && (
                      <button className="btn btn-outline btn-sm" onClick={() => stopGroupTasks(group)} title={t("暂停本剧下载")}>
                        <Pause size={14} />{t("暂停")}
                      </button>
                    )}
                    {pausedIds.length > 0 && (
                      <button className="btn btn-primary btn-sm" onClick={() => retryTasksList(pausedIds, `《${group.title}》分集`, 'resume')} title={t("继续下载已暂停分集")}>
                        <Play size={14} />{t("继续")}
                      </button>
                    )}
                    {failedIds.length > 0 && (
                      <button className="btn btn-outline btn-sm" onClick={() => retryTasksList(failedIds, `《${group.title}》分集`, 'retry')} title={t("重试失败分集")}>
                        <RefreshCw size={14} />{t("重试")}
                      </button>
                    )}
                    {merge?.status === 'running' && (
                      <button className="btn btn-outline btn-sm" onClick={() => cancelMerge(merge.id)}>
                        <X size={14} />{t("取消合并")}
                      </button>
                    )}
                    {canManualMerge && (
                      <button className="btn btn-primary btn-sm" disabled={mergingId === group.seriesId} onClick={() => triggerManualMerge(group)}>
                        <Layers size={14} />{t(mergingId === group.seriesId ? '合并中…' : '合并为单文件')}
                      </button>
                    )}
                    {hasMergedFile ? (
                      <>
                        <button
                          className="btn btn-primary btn-sm"
                          title={t(playMode === 'builtin' ? '使用内置播放器播放（可在设置修改默认方式）' : '使用系统默认播放器播放（可在设置修改默认方式）')}
                          onClick={() => playGroup(group, playMode)}
                        >
                          <Play size={14} />{t("播放")}
                        </button>
                        <button
                          className="btn btn-outline btn-sm"
                          title={t(playMode === 'builtin' ? '改用系统默认播放器播放' : '改用内置播放器播放')}
                          onClick={() => playGroup(group, playMode === 'builtin' ? 'browser' : 'builtin')}
                        >
                          {playMode === 'builtin' ? <ExternalLink size={14} /> : <Film size={14} />}
                          {t(playMode === 'builtin' ? '系统播放' : '内置播放')}
                        </button>
                      </>
                    ) : group.completed > 0 ? (
                      <button
                        className="btn btn-outline btn-sm"
                        title={t('使用内置播放器播放（合并为单文件后可使用系统默认播放器播放）')}
                        onClick={() => playGroup(group, 'builtin')}
                      >
                        <Film size={14} />{t('内置播放')}
                      </button>
                    ) : null}
                    {(merge?.status === 'completed' || group.completed > 0) && (
                      <button className="icon-btn" title={t("打开所在文件夹")} onClick={() => openGroupFolder(group)}>
                        <Folder size={16} />
                      </button>
                    )}
                    {group.tasks.length > 0 && (
                      <button className="icon-btn" title={t(expanded ? '收起分集明细' : '展开分集明细')} onClick={() => toggleExpand(group.seriesId)}>
                        {expanded ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                      </button>
                    )}
                    <button className="icon-btn icon-btn-danger" title={t("删除本剧记录")} onClick={() => askDeleteGroup(group)}>
                      <Trash2 size={16} />
                    </button>
                  </div>
                </div>

                {expanded && group.tasks.length > 0 && (
                  <div className="dm-group-episodes">
                    {group.tasks.map((task) => {
                      const waitingRetry = isWaitingRetry(task);
                      const canStop = task.status === 'downloading' || task.status === 'pending' || waitingRetry;
                      const canRetry = task.status === 'failed' || task.status === 'stopped';
                      const pct = task.progress || 0;
                      return (
                        <div key={task.id} className="dm-episode-row">
                          <div className="dm-episode-info">
                            <span className="dm-episode-name">{task.title || task.filename}</span>
                            <span className={`status-tag status-${waitingRetry ? 'pending' : task.status}`}>
                              {t(waitingRetry ? '等待重试' : STATUS_TEXT[task.status] || task.status)}
                            </span>
                            {task.actualQuality && <span className="dm-size">{task.actualQuality}</span>}
                            {task.status === 'downloading' && task.totalBytes > 0 && (
                              <span className="dm-size">{fmtBytes(task.receivedBytes)} / {fmtBytes(task.totalBytes)} ({pct}%)</span>
                            )}
                            {waitingRetry && (
                              <span className="dm-size">{t("自动重试 ")}{task.sourceRetries}/{task.sourceRetryLimit || 3} · {new Date(task.retryAt).toLocaleTimeString(getLanguage(), { hour12: false })}</span>
                            )}
                            {['failed', 'stopped'].includes(task.status) && task.error && (
                              <span className="dm-error">{t(task.error)}</span>
                            )}
                          </div>
                          <div className="dm-episode-actions">
                            {canStop && (
                              <button className="icon-btn" title={t("暂停")} onClick={async () => {
                                setTasks(prev => prev.map(item => item.id === task.id ? { ...item, status: 'stopped', error: '' } : item));
                                liveProgressRef.current.delete(task.id);
                                await window.electronAPI.stopDownload(task.id);
                                loadQueue();
                              }}>
                                <Pause size={14} />
                              </button>
                            )}
                            {canRetry && (
                              <button
                                className="icon-btn"
                                title={t(task.status === 'stopped' ? '继续' : '重试')}
                                onClick={async () => {
                                  setTasks(prev => prev.map(item => item.id === task.id ? { ...item, status: 'pending', progress: 0, receivedBytes: 0, totalBytes: 0, error: '' } : item));
                                  await window.electronAPI.retryTask(task.id);
                                  loadQueue();
                                }}
                              >
                                {task.status === 'stopped' ? <Play size={14} /> : <RefreshCw size={14} />}
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}

      {toast && (
        <div className={`dm-toast dm-toast-${toast.type}`} role={toast.type === 'error' ? 'alert' : 'status'} onClick={() => setToast(null)}>
          {t(toast.text)}
        </div>
      )}

      {confirmAsk && (
        <div className="player-confirm-mask" onClick={() => setConfirmAsk(null)}>
          <div className="player-confirm" role="dialog" aria-modal="true" aria-label={t(confirmAsk.title)} tabIndex={-1} onClick={(e) => e.stopPropagation()}>
            <div className="player-confirm-title">
              <Trash2 size={17} />
              {t(confirmAsk.title)}
            </div>
            <div className="player-confirm-msg">
              {confirmAsk.count > 0 ? (
                <p>{t("共 ")}{t(confirmAsk.count)}{t(" 个分集任务，其中 ")}{t(confirmAsk.withFile)}{t(" 个已下载完成")}{t(confirmAsk.estBytes > 0 ? `（约 ${fmtSize(confirmAsk.estBytes)}）` : '')}。</p>
              ) : (
                <p>{t("将移除该剧的下载与合并记录")}{t(confirmAsk.estBytes > 0 ? `（本地文件约 ${fmtSize(confirmAsk.estBytes)}）` : '')}。</p>
              )}
              <label className="dm-confirm-check">
                <input
                  type="checkbox"
                  checked={!!confirmAsk._del}
                  onChange={(e) => setConfirmAsk({ ...confirmAsk, _del: e.target.checked })}
                />
                <span>{t("同时删除本地文件和文件夹")}{t(confirmAsk.estBytes > 0 ? `（释放约 ${fmtSize(confirmAsk.estBytes)}）` : '')}</span>
              </label>
              <p className="dm-confirm-hint">{t("勾选后将尝试删除该剧对应的本地文件夹（文件不存在或删除失败会自动跳过）；取消勾选则只移除记录。")}</p>
            </div>
            <div className="player-confirm-foot">
              <button className="btn btn-outline" onClick={() => setConfirmAsk(null)}>{t("取消")}</button>
              <button
                className={`btn ${confirmAsk._del ? 'btn-danger-solid' : 'btn-primary'}`}
                onClick={async () => {
                  const fn = confirmAsk.onOk;
                  const del = !!confirmAsk._del;
                  setConfirmAsk(null);
                  await fn(del);
                }}
              >
                {t(confirmAsk._del ? '删除任务和文件' : '移除记录')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default DownloadManager;
