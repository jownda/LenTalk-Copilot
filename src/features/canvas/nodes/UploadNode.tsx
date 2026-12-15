import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type SyntheticEvent,
} from 'react';
import {
  Handle,
  Position,
  useUpdateNodeInternals,
  type NodeProps,
} from '@xyflow/react';
import { Upload } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import {
  AUDIO_NODE_DEFAULT_HEIGHT,
  AUDIO_NODE_DEFAULT_WIDTH,
  CANVAS_NODE_TYPES,
  EXPORT_RESULT_NODE_MIN_HEIGHT,
  EXPORT_RESULT_NODE_MIN_WIDTH,
  type UploadImageNodeData,
} from '@/features/canvas/domain/canvasNodes';
import {
  resolveMinEdgeFittedSize,
} from '@/features/canvas/application/imageNodeSizing';
import {
  isNodeUsingDefaultDisplayName,
  resolveNodeDisplayName,
} from '@/features/canvas/domain/nodeDisplay';
import { canvasEventBus } from '@/features/canvas/application/canvasServices';
import { NodeHeader, NODE_HEADER_FLOATING_POSITION_CLASS } from '@/features/canvas/ui/NodeHeader';
import {
  prepareNodeImageFromFile,
  resolveImageDisplayUrl,
} from '@/features/canvas/application/imageData';
import { CanvasNodeImage } from '@/features/canvas/ui/CanvasNodeImage';
import { useCanvasImageSourceAuto } from '@/features/canvas/ui/useCanvasImageSource';
import { MediaDimensionsLabel, useHoverIntent, useImageDimensions, useMediaByteSize } from '@/features/canvas/ui/MediaDimensions';
import { NodeResizeHandle } from '@/features/canvas/ui/NodeResizeHandle';
import { resolveMediaNodeResizeBounds } from '@/features/canvas/application/aspectLockedResize';
import { useCanvasStore } from '@/stores/canvasStore';
import { useSettingsStore } from '@/stores/settingsStore';

type UploadNodeProps = NodeProps & {
  id: string;
  data: UploadImageNodeData;
  selected?: boolean;
};

function resolveNodeDimension(value: number | undefined, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 1) {
    return Math.round(value);
  }
  return fallback;
}

type LocalUploadMediaType = 'image' | 'video' | 'audio';

function resolveLocalUploadMediaType(file: File): LocalUploadMediaType | null {
  if (file.type.startsWith('image/')) return 'image';
  if (file.type.startsWith('video/')) return 'video';
  if (file.type.startsWith('audio/')) return 'audio';

  const extension = file.name.split('.').pop()?.toLowerCase() ?? '';
  if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif', 'heic', 'heif'].includes(extension)) return 'image';
  if (['mp4', 'mov', 'm4v', 'webm', 'avi', 'mkv'].includes(extension)) return 'video';
  if (['mp3', 'm4a', 'wav', 'aac', 'flac', 'ogg'].includes(extension)) return 'audio';
  return null;
}

function resolveDroppedLocalFiles(event: DragEvent<HTMLElement>): File[] {
  const directFiles = Array.from(event.dataTransfer.files ?? []);
  if (directFiles.length > 0) {
    return directFiles;
  }

  return Array.from(event.dataTransfer.items || [])
    .filter((candidate) => candidate.kind === 'file')
    .map((candidate) => candidate.getAsFile())
    .filter((file): file is File => Boolean(file));
}

export const UploadNode = memo(({ id, data, selected, width, height }: UploadNodeProps) => {
  const { t } = useTranslation();
  const updateNodeInternals = useUpdateNodeInternals();
  const setSelectedNode = useCanvasStore((state) => state.setSelectedNode);
  const updateNodeData = useCanvasStore((state) => state.updateNodeData);
  const useUploadFilenameAsNodeTitle = useSettingsStore((state) => state.useUploadFilenameAsNodeTitle);
  const syncMediaNodeMediaSize = useCanvasStore((state) => state.syncMediaNodeMediaSize);
  const inputRef = useRef<HTMLInputElement>(null);
  const uploadSequenceRef = useRef(0);
  const uploadPerfRef = useRef<{
    sequence: number;
    name: string;
    size: number;
    startedAt: number;
    transientLoaded: boolean;
    stableLoaded: boolean;
  } | null>(null);
  const [transientPreviewUrl, setTransientPreviewUrl] = useState<string | null>(null);
  const resolvedAspectRatio = data.aspectRatio || '1:1';
  const compactSize = resolveMinEdgeFittedSize(resolvedAspectRatio, {
    minWidth: EXPORT_RESULT_NODE_MIN_WIDTH,
    minHeight: EXPORT_RESULT_NODE_MIN_HEIGHT,
  });
  const resolvedWidth = resolveNodeDimension(width, compactSize.width);
  const resolvedHeight = resolveNodeDimension(height, compactSize.height);
  const resolvedTitle = useMemo(() => {
    const sourceFileName = typeof data.sourceFileName === 'string' ? data.sourceFileName.trim() : '';
    if (
      useUploadFilenameAsNodeTitle
      && sourceFileName
      && isNodeUsingDefaultDisplayName(CANVAS_NODE_TYPES.upload, data)
    ) {
      return sourceFileName;
    }

    return resolveNodeDisplayName(CANVAS_NODE_TYPES.upload, data);
  }, [data, useUploadFilenameAsNodeTitle]);

  const clearTransientPreview = useCallback(() => {
    setTransientPreviewUrl((current) => {
      if (current) {
        URL.revokeObjectURL(current);
      }
      return null;
    });
  }, []);

  /**
   * 把单个文件写进当前节点, 并返回写入后该节点的尺寸。
   *
   * 返回尺寸是给"同批其余素材"定落点用的: 内容写进来之后节点会按图片比例
   * 自动放大(媒体则换成紧凑的媒体节点尺寸), 若按写入前的旧尺寸贴右侧排布,
   * 放大后的节点就会压住新节点。
   */
  const processFile = useCallback(
    async (file: File): Promise<{ width: number; height: number } | null> => {
      const mediaType = resolveLocalUploadMediaType(file);
      if (!mediaType) {
        return null;
      }
      if (mediaType !== 'image') {
        canvasEventBus.publish('upload-node/convert-media', {
          nodeId: id,
          file,
          mediaType,
        });
        // 视频/音频会被换成媒体节点, 尺寸取该类型的注册默认值(与 replaceNodeType 一致)。
        return { width: AUDIO_NODE_DEFAULT_WIDTH, height: AUDIO_NODE_DEFAULT_HEIGHT };
      }

      const sequence = uploadSequenceRef.current + 1;
      uploadSequenceRef.current = sequence;
      const started = performance.now();
      clearTransientPreview();
      const optimisticPreviewUrl = URL.createObjectURL(file);
      setTransientPreviewUrl(optimisticPreviewUrl);
      uploadPerfRef.current = {
        sequence,
        name: file.name,
        size: file.size,
        startedAt: started,
        transientLoaded: false,
        stableLoaded: false,
      };
      requestAnimationFrame(() => {
        const perf = uploadPerfRef.current;
        if (!perf || perf.sequence !== sequence) {
          return;
        }
        console.info(
          `[upload-perf][e2e] preview-state-committed nodeId=${id} name="${file.name}" elapsed=${Math.round(performance.now() - started)}ms`
        );
      });

      try {
        const prepared = await prepareNodeImageFromFile(file);
        const aspectRatio = prepared.aspectRatio || '1:1';
        const nextData: Partial<UploadImageNodeData> = {
          imageUrl: prepared.imageUrl,
          previewImageUrl: prepared.previewImageUrl,
          aspectRatio,
          sourceFileName: file.name,
        };
        if (useUploadFilenameAsNodeTitle) {
          nextData.displayName = file.name;
        }
        updateNodeData(id, nextData);

        console.info(
          `[upload-perf][node] processFile success nodeId=${id} name="${file.name}" size=${file.size}B elapsed=${Math.round(performance.now() - started)}ms`
        );
        // 与 store 里 maybeApplyImageAutoResize 用的同一套算法, 保证算出的落点对得上实际尺寸。
        return resolveMinEdgeFittedSize(aspectRatio, {
          minWidth: EXPORT_RESULT_NODE_MIN_WIDTH,
          minHeight: EXPORT_RESULT_NODE_MIN_HEIGHT,
        });
      } catch (error) {
        if (uploadSequenceRef.current === sequence) {
          clearTransientPreview();
        }
        console.error(
          `[upload-perf][node] processFile failed nodeId=${id} name="${file.name}" size=${file.size}B elapsed=${Math.round(performance.now() - started)}ms`,
          error
        );
        throw error;
      }
    },
    [clearTransientPreview, id, updateNodeData, useUploadFilenameAsNodeTitle]
  );

  /**
   * 一次选中多个文件时的统一入口。
   *
   * 首个文件照旧写进当前节点: 双击的就是这个节点, 把它当作首个素材的落点最符合直觉,
   * 也保住了节点已有的连线和标题。其余文件交给画布落成新节点 —— 只有画布拿得到
   * 全部节点坐标, 知道该往哪儿避让, 节点自己算不出不重叠的位置。
   */
  const processFiles = useCallback(
    async (files: File[]) => {
      const accepted = files.filter((file) => resolveLocalUploadMediaType(file));
      if (accepted.length === 0) {
        return;
      }

      const [first, ...rest] = accepted;
      const appliedSize = await processFile(first);
      if (rest.length > 0) {
        canvasEventBus.publish('upload-node/import-files', {
          nodeId: id,
          files: rest,
          firstFileMinWidth: appliedSize?.width ?? 0,
        });
      }
    },
    [id, processFile]
  );

  const handleImageLoad = useCallback((event: SyntheticEvent<HTMLImageElement>) => {
    // 画面一加载出来就按真实宽高把边框重算成同比例: 上传节点的盒子就是画面,
    // 没有缩放把手(见下方 render), 边框只跟着画面走。
    const image = event.currentTarget;
    if (image.naturalWidth > 0 && image.naturalHeight > 0) {
      syncMediaNodeMediaSize(id, image.naturalWidth, image.naturalHeight);
    }

    const perf = uploadPerfRef.current;
    if (!perf) {
      return;
    }

    const displayedSrc = event.currentTarget.currentSrc || event.currentTarget.src || '';
    const isTransient = displayedSrc.startsWith('blob:');
    const now = performance.now();

    if (isTransient && !perf.transientLoaded) {
      perf.transientLoaded = true;
      console.info(
        `[upload-perf][e2e] first-visible transient nodeId=${id} name="${perf.name}" size=${perf.size}B elapsed=${Math.round(now - perf.startedAt)}ms`
      );
      requestAnimationFrame(() => {
        const nextPerf = uploadPerfRef.current;
        if (!nextPerf || nextPerf.sequence !== perf.sequence) {
          return;
        }
        console.info(
          `[upload-perf][e2e] first-painted transient nodeId=${id} name="${nextPerf.name}" elapsed=${Math.round(performance.now() - nextPerf.startedAt)}ms`
        );
      });
      return;
    }

    if (!isTransient && !perf.stableLoaded) {
      perf.stableLoaded = true;
      console.info(
        `[upload-perf][e2e] stable-visible nodeId=${id} name="${perf.name}" size=${perf.size}B elapsed=${Math.round(now - perf.startedAt)}ms`
      );
      if (uploadSequenceRef.current === perf.sequence) {
        clearTransientPreview();
      }
      requestAnimationFrame(() => {
        const nextPerf = uploadPerfRef.current;
        if (!nextPerf || nextPerf.sequence !== perf.sequence) {
          return;
        }
        console.info(
          `[upload-perf][e2e] stable-painted nodeId=${id} name="${nextPerf.name}" elapsed=${Math.round(performance.now() - nextPerf.startedAt)}ms`
        );
      });
    }
  }, [clearTransientPreview, id, syncMediaNodeMediaSize]);

  const handleDrop = useCallback(
    async (event: DragEvent<HTMLElement>) => {
      event.preventDefault();
      event.stopPropagation();
      await processFiles(resolveDroppedLocalFiles(event));
    },
    [processFiles]
  );

  const handleDragOver = useCallback((event: DragEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
  }, []);

  const handleFileChange = useCallback(
    async (event: ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(event.target.files ?? []);
      // 先清空 value: 已把 FileList 拷成数组, 此时清空不会再丢文件,
      // 而且清空后连续选同一批文件也能再次触发 change。
      event.target.value = '';
      await processFiles(files);
    },
    [processFiles]
  );

  useEffect(() => {
    return canvasEventBus.subscribe('upload-node/reupload', ({ nodeId }) => {
      if (nodeId !== id) {
        return;
      }
      inputRef.current?.click();
    });
  }, [id]);

  useEffect(() => {
    return canvasEventBus.subscribe('upload-node/paste-image', ({ nodeId, file }) => {
      if (nodeId !== id || !file.type.startsWith('image/')) {
        return;
      }
      void processFile(file);
    });
  }, [id, processFile]);

  const handleNodeClick = useCallback(() => {
    setSelectedNode(id);
  }, [id, setSelectedNode]);

  const handleNodeDoubleClick = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    if (target?.closest('button, input, textarea, select, .react-flow__handle')) {
      return;
    }
    event.stopPropagation();
    inputRef.current?.click();
  }, []);

  useEffect(() => () => {
    uploadPerfRef.current = null;
    clearTransientPreview();
  }, [clearTransientPreview]);

  // 上传中的临时预览(blob:/data:)优先 —— 它比任何落盘图都新。
  // 其余交给统一判定：小尺寸走落盘缩略图（重开项目同步命中），放大到阈值以上才读原图。
  // ⚠️ 用 `...Auto` 版本：只订阅「是否跨过原图阈值」，平移画布不会重渲染。
  const persistedImageSource = useCanvasImageSourceAuto(data.imageUrl, data.previewImageUrl);
  const imageSource = transientPreviewUrl ?? persistedImageSource.url;
  const imageIsPlaceholder = transientPreviewUrl ? false : persistedImageSource.isPlaceholder;
  // 尺寸/体积标注改为悬停延迟显示, 避免常驻文字干扰画面。
  const mediaHover = useHoverIntent();
  // 🔴 探测按需触发：标注悬停 1.5s 才显示，而这两个 hook 会加载原图 / 发 IPC。
  const imageDimensions = useImageDimensions(
    data.imageUrl ? resolveImageDisplayUrl(data.imageUrl) : imageSource,
    mediaHover.visible,
  );
  // 体积按原始来源探测, asset:// / blob: 预览地址无法还原成本地文件。
  const mediaByteSize = useMediaByteSize(data.imageUrl, mediaHover.visible);

  useEffect(() => {
    updateNodeInternals(id);
  }, [id, resolvedHeight, resolvedWidth, updateNodeInternals]);

  return (
    <div
      className={`
        group relative flex flex-col overflow-visible rounded-[var(--node-radius)] border bg-surface-dark/85 p-0 transition-colors duration-150
        ${selected
          ? 'border-accent shadow-[0_0_0_1px_rgba(59,130,246,0.32)]'
          : 'border-[rgba(15,23,42,0.22)] hover:border-[rgba(15,23,42,0.34)] dark:border-[rgba(255,255,255,0.22)] dark:hover:border-[rgba(255,255,255,0.34)]'}
      `}
      style={{ width: resolvedWidth, height: resolvedHeight }}
      onClick={handleNodeClick}
      onDoubleClick={handleNodeDoubleClick}
      onDrop={handleDrop}
      onDragOver={handleDragOver}
      {...mediaHover.hoverProps}
    >
      <NodeHeader
        className={NODE_HEADER_FLOATING_POSITION_CLASS}
        icon={<Upload className="h-4 w-4" />}
        titleText={resolvedTitle}
        editable
        onTitleChange={(nextTitle) => updateNodeData(id, { displayName: nextTitle })}
      />

      {data.imageUrl || transientPreviewUrl ? (
        <div
          className="block min-h-0 h-full w-full flex-1 overflow-hidden rounded-[var(--node-radius)] bg-bg-dark"
        >
          <CanvasNodeImage
            src={imageSource ?? ''}
            placeholder={imageIsPlaceholder}
            viewerSourceUrl={data.imageUrl ? resolveImageDisplayUrl(data.imageUrl) : null}
            alt={t('node.upload.uploadedAlt')}
            className="h-full w-full object-contain"
            onLoad={handleImageLoad}
          />
        </div>
      ) : (
        <label
          className="block h-full w-full overflow-hidden rounded-[var(--node-radius)] bg-bg-dark"
        >
          <div className="flex h-full w-full cursor-pointer flex-col items-center justify-center gap-2 text-text-muted/85">
            <Upload className="h-7 w-7 opacity-60" />
            <span className="px-3 text-center text-[12px] leading-6">{t('node.upload.hint')}</span>
          </div>
        </label>
      )}
      <MediaDimensionsLabel
        dimensions={imageDimensions}
        fileSize={mediaByteSize}
        visible={mediaHover.visible}
      />
      <input
        ref={inputRef}
        type="file"
        accept="image/*,video/*,audio/*"
        multiple
        className="hidden"
        onChange={handleFileChange}
      />

      <Handle
        type="source"
        id="source"
        position={Position.Right}
        className="!h-6 !w-6 !border-[8px] !border-surface-dark !bg-accent"
      />
      {/* 上传节点（菜单里的「上传图片」）以前没有缩放把手，用户拖不动大小。
          边界与等比修正都走 store 的 `upload` 配置，拖边框只会等比缩放。 */}
      <NodeResizeHandle
        {...resolveMediaNodeResizeBounds(CANVAS_NODE_TYPES.upload, data as Record<string, unknown>)}
      />
    </div>
  );
});

UploadNode.displayName = 'UploadNode';
