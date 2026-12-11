<!--
@file: src/components/image-editor/editor-canvas.svelte
@component
**Responsive canvas wrapper using svelte-canvas**
Handles canvas sizing, empty states, and provides proper container
for the image editor canvas with reactive rendering.

#### Props
- `hasImage`: Whether an image is currently loaded
- `containerRef`: Reference to bind the container element
-->

<script lang="ts">
	import Button from '@components/ui/button.svelte';
	import { imageEditorStore } from '@components/image-editor/image-editor-store.svelte';
	import { logger } from '@utils/logger';
	import type { Snippet } from 'svelte';
	import { onMount, untrack } from 'svelte';
	import { fade } from 'svelte/transition';
	import { Canvas, Layer } from 'svelte-canvas';

	interface BlurRegion {
		id: string;
		x: number;
		y: number;
		width: number;
		height: number;
		rotation: number;
		flipped: boolean;
		strength: number;
	}

	interface CanvasActiveTool {
		handleMouseDown?: (e: MouseEvent, width: number, height: number, x: number, y: number) => void;
		handleMouseMove?: (e: MouseEvent, width: number, height: number, x: number, y: number) => void;
		handleMouseUp?: (e: MouseEvent, width: number, height: number, x: number, y: number) => void;
	}

	// Props
	let {
		hasImage = false,
		isLoading = false,
		loadingMessage = 'Loading...',
		loadingProgress = undefined,
		containerRef = $bindable(),
		containerWidth = $bindable(0),
		containerHeight = $bindable(0),
		activeTool = null,
		ondrop,
		onupload,
		children
	}: {
		hasImage?: boolean;
		isLoading?: boolean;
		loadingMessage?: string;
		loadingProgress?: number;
		containerRef?: HTMLDivElement;
		containerWidth?: number;
		containerHeight?: number;
		activeTool?: CanvasActiveTool | null;
		ondrop?: (file: File) => void;
		onupload?: () => void;
		children?: Snippet;
	} = $props();

	let mounted = $state(false);
	let isDragging = $state(false);
	let isPanning = $state(false);
	let lastPos = { x: 0, y: 0 };
	let resizeObserver: ResizeObserver;

	const storeState = imageEditorStore.state;

	function resolveCanvasBackground(): string {
		if (!containerRef) return '#1a1a1a';
		const styles = getComputedStyle(containerRef);
		return (
			styles.getPropertyValue('--editor-canvas-bg').trim() ||
			styles.getPropertyValue('--editor-chrome-bg').trim() ||
			(imageEditorStore.isMobile ? '#1a1a1a' : '#0a0a0a')
		);
	}

	function handleDragOver(e: DragEvent) {
		e.preventDefault();
		if (!hasImage) {
			isDragging = true;
		}
	}

	function handleDragLeave(e: DragEvent) {
		e.preventDefault();
		isDragging = false;
	}

	function handleDrop(e: DragEvent) {
		e.preventDefault();
		isDragging = false;

		const files = e.dataTransfer?.files;
		if (files?.[0]) {
			ondrop?.(files[0]);
		}
	}

	// --- Web Worker for Filter Processing ---
	// Sharpness is baked into a capped preview bitmap. Pan and zoom only redraw that bitmap.
	let _filterWorker: Worker | null = $state(null);
	let workerFailed = $state(false);
	let sharpenedPreview = $state<ImageBitmap | null>(null);
	let previewToken = 0;
	let compareDragging = $state(false);
	let compareHover = $state(false);

	const COMPARE_HIT = 16;

	function nearCompareSplit(x: number) {
		if (storeState.compareSliderPosition <= 0 || containerWidth <= 0) return false;
		return Math.abs(x - (containerWidth * storeState.compareSliderPosition) / 100) <= COMPARE_HIT;
	}

	// --- Touch gesture state for pinch-to-zoom and two-finger pan ---
	let touchStartDistance = $state(0);
	let touchStartZoom = $state(1);
	let touchStartMidpoint = $state({ x: 0, y: 0 });
	let isMultiTouch = $state(false);
	let lastToolCanvasPoint = { x: 0, y: 0 };

	// Interactive Panning & Tool Delegation
	function canvasPointer(e: MouseEvent | Touch, el: EventTarget | null) {
		const node = el as HTMLElement;
		const rect = node.getBoundingClientRect();
		return {
			x: e.clientX - rect.left,
			y: e.clientY - rect.top
		};
	}

	function handleMouseDown(e: MouseEvent) {
		if (!hasImage) return;

		const pt = canvasPointer(e, e.currentTarget);
		lastToolCanvasPoint = pt;

		if (nearCompareSplit(pt.x)) {
			compareDragging = true;
			return;
		}

		if (activeTool?.handleMouseDown) {
			activeTool.handleMouseDown(e, containerWidth, containerHeight, pt.x, pt.y);
		} else {
			isPanning = true;
			lastPos = { x: e.clientX, y: e.clientY };
		}
	}

	function getRegionOffsets(
		imageElement: HTMLImageElement,
		crop: { x: number; y: number; width: number; height: number } | null
	) {
		if (crop) {
			return {
				offsetX: -crop.x - crop.width / 2,
				offsetY: -crop.y - crop.height / 2
			};
		}

		return {
			offsetX: -imageElement.width / 2,
			offsetY: -imageElement.height / 2
		};
	}

	function handleMouseMove(e: MouseEvent) {
		if (!hasImage) {
			return;
		}

		if (compareDragging) {
			const pt = canvasPointer(e, e.currentTarget);
			const width = containerWidth || 1;
			storeState.compareSliderPosition = Math.max(1, Math.min(100, (pt.x / width) * 100));
			return;
		}

		compareHover = nearCompareSplit(canvasPointer(e, e.currentTarget).x);

		if (activeTool?.handleMouseMove) {
			const pt = canvasPointer(e, e.currentTarget);
			lastToolCanvasPoint = pt;
			activeTool.handleMouseMove(e, containerWidth, containerHeight, pt.x, pt.y);
		} else if (isPanning) {
			const dx = e.clientX - lastPos.x;
			const dy = e.clientY - lastPos.y;
			storeState.translateX += dx;
			storeState.translateY += dy;
			lastPos = { x: e.clientX, y: e.clientY };
		}
	}

	function handleMouseUp(e: MouseEvent) {
		if (compareDragging) {
			compareDragging = false;
			return;
		}
		if (activeTool?.handleMouseUp) {
			const pt = canvasPointer(e, e.currentTarget);
			lastToolCanvasPoint = pt;
			activeTool.handleMouseUp(e, containerWidth, containerHeight, pt.x, pt.y);
		}
		isPanning = false;
	}

	function handleWheel(e: WheelEvent) {
		if (!hasImage) return;
		e.preventDefault();
		const zoomSpeed = 0.001;
		const delta = -e.deltaY;
		const newZoom = storeState.zoom * (1 + delta * zoomSpeed);
		storeState.zoom = Math.max(0.1, Math.min(5, newZoom));
	}

	// --- Compare Slider: toggle via toolbar button (state in store) ---

	// --- Touch Gestures (Mobile-First Polish) ---

	/** Calculate distance between two touch points for pinch detection */
	function getTouchDistance(touches: TouchList): number {
		const dx = touches[0].clientX - touches[1].clientX;
		const dy = touches[0].clientY - touches[1].clientY;
		return Math.sqrt(dx * dx + dy * dy);
	}

	function getTouchMidpoint(touches: TouchList): { x: number; y: number } {
		return {
			x: (touches[0].clientX + touches[1].clientX) / 2,
			y: (touches[0].clientY + touches[1].clientY) / 2
		};
	}

	function handleTouchStart(e: TouchEvent) {
		if (!hasImage) return;

		if (e.touches.length === 2) {
			// Pinch-to-zoom: capture initial state
			e.preventDefault();
			isMultiTouch = true;
			touchStartDistance = getTouchDistance(e.touches);
			touchStartZoom = storeState.zoom;
			touchStartMidpoint = getTouchMidpoint(e.touches);
		} else if (
			e.touches.length === 1 &&
			nearCompareSplit(canvasPointer(e.touches[0], e.currentTarget).x)
		) {
			e.preventDefault();
			compareDragging = true;
		} else if (e.touches.length === 1 && activeTool?.handleMouseDown) {
			e.preventDefault();
			const touch = e.touches[0];
			const pt = canvasPointer(touch, e.currentTarget);
			lastToolCanvasPoint = pt;
			activeTool.handleMouseDown(
				new MouseEvent('mousedown', { clientX: touch.clientX, clientY: touch.clientY }),
				containerWidth,
				containerHeight,
				pt.x,
				pt.y
			);
		} else if (e.touches.length === 1) {
			// Single touch: start panning
			isPanning = true;
			lastPos = { x: e.touches[0].clientX, y: e.touches[0].clientY };
		}
	}

	function handleTouchMove(e: TouchEvent) {
		if (!hasImage) return;

		if (e.touches.length === 2 && isMultiTouch) {
			e.preventDefault();
			const currentDistance = getTouchDistance(e.touches);
			const scale = currentDistance / touchStartDistance;
			storeState.zoom = Math.max(0.1, Math.min(5, touchStartZoom * scale));

			// Pan by midpoint movement (with dead zone to avoid jitter)
			const currentMidpoint = getTouchMidpoint(e.touches);
			const dx = currentMidpoint.x - touchStartMidpoint.x;
			const dy = currentMidpoint.y - touchStartMidpoint.y;
			if (Math.abs(dx) > 1.5 || Math.abs(dy) > 1.5) {
				storeState.translateX += dx;
				storeState.translateY += dy;
				touchStartMidpoint = currentMidpoint;
			}
		} else if (e.touches.length === 1 && compareDragging) {
			e.preventDefault();
			const pt = canvasPointer(e.touches[0], e.currentTarget);
			const width = containerWidth || 1;
			storeState.compareSliderPosition = Math.max(1, Math.min(100, (pt.x / width) * 100));
		} else if (e.touches.length === 1 && isPanning) {
			const dx = e.touches[0].clientX - lastPos.x;
			const dy = e.touches[0].clientY - lastPos.y;
			storeState.translateX += dx;
			storeState.translateY += dy;
			lastPos = { x: e.touches[0].clientX, y: e.touches[0].clientY };
		} else if (e.touches.length === 1 && activeTool?.handleMouseMove) {
			e.preventDefault();
			const touch = e.touches[0];
			const pt = canvasPointer(touch, e.currentTarget);
			lastToolCanvasPoint = pt;
			activeTool.handleMouseMove(
				new MouseEvent('mousemove', { clientX: touch.clientX, clientY: touch.clientY }),
				containerWidth,
				containerHeight,
				pt.x,
				pt.y
			);
		}
	}

	function handleTouchEnd(_e: TouchEvent) {
		const wasCompare = compareDragging;
		isMultiTouch = false;
		isPanning = false;
		compareDragging = false;
		if (wasCompare) return;
		if (activeTool?.handleMouseUp) {
			activeTool.handleMouseUp(
				new MouseEvent('mouseup', {}),
				containerWidth,
				containerHeight,
				lastToolCanvasPoint.x,
				lastToolCanvasPoint.y
			);
		}
	}

	// Helper: Build CSS filter string from all filter values
	function buildFilterString(filters: Record<string, number>): string {
		const parts: string[] = [];

		// Basic filters
		if (filters.brightness !== undefined && filters.brightness !== 0) {
			parts.push(`brightness(${100 + filters.brightness}%)`);
		}
		if (filters.contrast !== undefined && filters.contrast !== 0) {
			parts.push(`contrast(${100 + filters.contrast}%)`);
		}
		if (filters.saturation !== undefined && filters.saturation !== 0) {
			parts.push(`saturate(${100 + filters.saturation}%)`);
		}

		// Detail adjustments: approximate clarity/sharpness with contrast/brightness/saturation.
		if (filters.clarity !== undefined && filters.clarity !== 0) {
			const clarity = filters.clarity;
			if (clarity > 0) {
				parts.push(`contrast(${100 + clarity * 0.42}%)`);
				parts.push(`saturate(${100 + clarity * 0.18}%)`);
				parts.push(`brightness(${100 - clarity * 0.05}%)`);
			} else {
				const softness = Math.abs(clarity);
				parts.push(`contrast(${100 - softness * 0.26}%)`);
				parts.push(`brightness(${100 + softness * 0.1}%)`);
				parts.push(`saturate(${100 - softness * 0.08}%)`);
			}
		}

		// Tone adjustments are approximated with brightness/contrast because
		// the CSS filter pipeline does not offer a native highlights/shadows filter.
		if (filters.highlights !== undefined && filters.highlights !== 0) {
			const highlights = filters.highlights;
			if (highlights > 0) {
				parts.push(`brightness(${100 + highlights * 0.25}%)`);
				parts.push(`contrast(${100 - highlights * 0.08}%)`);
			} else {
				const lift = Math.abs(highlights);
				parts.push(`contrast(${100 + lift * 0.12}%)`);
				parts.push(`brightness(${100 - lift * 0.08}%)`);
			}
		}
		if (filters.shadows !== undefined && filters.shadows !== 0) {
			const shadows = filters.shadows;
			if (shadows > 0) {
				parts.push(`brightness(${100 + shadows * 0.2}%)`);
				parts.push(`contrast(${100 - shadows * 0.05}%)`);
			} else {
				const depth = Math.abs(shadows);
				parts.push(`brightness(${100 - depth * 0.18}%)`);
				parts.push(`contrast(${100 + depth * 0.1}%)`);
			}
		}

		// Color temperature (warm/cool)
		if (filters.temperature !== undefined && filters.temperature !== 0) {
			// Approximate temperature with sepia + hue-rotate
			const temp = filters.temperature;
			if (temp > 0) {
				parts.push(`sepia(${temp * 0.3}%)`);
				parts.push(`hue-rotate(${-temp * 0.2}deg)`);
			} else {
				parts.push(`hue-rotate(${Math.abs(temp) * 0.3}deg)`);
			}
		}

		// Tint (green/magenta)
		if (filters.tint !== undefined && filters.tint !== 0) {
			parts.push(`hue-rotate(${filters.tint * 1.5}deg)`);
		}

		// Exposure (similar to brightness but different curve)
		if (filters.exposure !== undefined && filters.exposure !== 0) {
			parts.push(`brightness(${100 + filters.exposure * 1.2}%)`);
		}

		// Vibrance (smart saturation boost for less saturated colors)
		if (filters.vibrance !== undefined && filters.vibrance !== 0) {
			parts.push(`saturate(${100 + filters.vibrance * 0.7}%)`);
		}

		return parts.join(' ');
	}

	function drawSourceImage(
		context: CanvasRenderingContext2D,
		imageElement: HTMLImageElement,
		crop: { x: number; y: number; width: number; height: number } | null,
		edited = true
	) {
		const bitmap = edited ? sharpenedPreview : null;
		const source: CanvasImageSource = bitmap ?? imageElement;
		const scaleX = bitmap && imageElement.width > 0 ? bitmap.width / imageElement.width : 1;
		const scaleY = bitmap && imageElement.height > 0 ? bitmap.height / imageElement.height : 1;

		if (crop) {
			context.drawImage(
				source,
				crop.x * scaleX,
				crop.y * scaleY,
				crop.width * scaleX,
				crop.height * scaleY,
				-crop.width / 2,
				-crop.height / 2,
				crop.width,
				crop.height
			);
			return;
		}

		context.drawImage(
			source,
			-imageElement.width / 2,
			-imageElement.height / 2,
			imageElement.width,
			imageElement.height
		);
	}

	function drawBlurRegions(
		context: CanvasRenderingContext2D,
		imageElement: HTMLImageElement,
		blurRegions: BlurRegion[],
		crop: { x: number; y: number; width: number; height: number } | null
	) {
		if (!blurRegions.length) {
			return;
		}

		for (const region of blurRegions) {
			const blurRadius = Math.max(1, region.strength / 12);
			const { offsetX, offsetY } = getRegionOffsets(imageElement, crop);
			const rx = region.x + offsetX;
			const ry = region.y + offsetY;

			context.save();

			if (region.rotation !== 0) {
				const cx = rx + region.width / 2;
				const cy = ry + region.height / 2;
				context.translate(cx, cy);
				context.rotate((region.rotation * Math.PI) / 180);
				if (region.flipped) {
					context.scale(-1, 1);
				}
				context.translate(-cx, -cy);
			}

			context.beginPath();
			context.rect(rx, ry, region.width, region.height);
			context.clip();

			context.fillStyle = 'rgba(59, 130, 246, 0.12)';
			context.fillRect(rx, ry, region.width, region.height);
			context.filter = `blur(${blurRadius}px)`;
			drawSourceImage(context, imageElement, crop);
			context.filter = 'none';

			context.restore();
		}
	}

	// Main image render function
	const renderImage = ({
		context,
		width,
		height
	}: {
		context: CanvasRenderingContext2D;
		width: number;
		height: number;
	}) => {
		const {
			imageElement,
			zoom,
			rotation,
			flipH,
			flipV,
			translateX,
			translateY,
			crop,
			filters,
			blurRegions,
			compareSliderPosition
		} = storeState;

		context.fillStyle = resolveCanvasBackground();
		context.fillRect(0, 0, width, height);

		if (!imageElement) return;

		context.imageSmoothingEnabled = true;
		context.imageSmoothingQuality = 'high';

		// During crop editing show the full image; the viewport frame selects the region
		const drawCrop = imageEditorStore.state.activeState === 'crop' ? null : crop;

		const isComparing = compareSliderPosition > 0;
		const activeFilters = isComparing
			? {
					brightness: 0,
					contrast: 0,
					saturation: 0,
					temperature: 0,
					tint: 0,
					exposure: 0,
					highlights: 0,
					shadows: 0,
					clarity: 0,
					vibrance: 0,
					sharpness: 0
				}
			: filters;

		if (isComparing) {
			// --- Split-screen compare: original left, edited end ---
			const splitX = (width * compareSliderPosition) / 100;

			// Draw original (left side)
			context.save();
			context.beginPath();
			context.rect(0, 0, splitX, height);
			context.clip();
			context.translate(width / 2 + translateX, height / 2 + translateY);
			context.scale(flipH ? -zoom : zoom, flipV ? -zoom : zoom);
			context.rotate((rotation * Math.PI) / 180);
			drawSourceImage(context, imageElement, drawCrop, false);
			context.restore();

			// Draw edited (end side)
			context.save();
			context.beginPath();
			context.rect(splitX, 0, width - splitX, height);
			context.clip();
			context.translate(width / 2 + translateX, height / 2 + translateY);
			context.scale(flipH ? -zoom : zoom, flipV ? -zoom : zoom);
			context.rotate((rotation * Math.PI) / 180);
			const editedFilterString = buildFilterString(filters);
			if (editedFilterString) context.filter = editedFilterString;
			drawSourceImage(context, imageElement, drawCrop, true);
			drawBlurRegions(
				context,
				imageElement,
				Array.isArray(blurRegions) ? (blurRegions as BlurRegion[]) : [],
				drawCrop
			);
			context.restore();

			// Draw divider line
			context.save();
			context.strokeStyle = 'rgba(255,255,255,0.6)';
			context.lineWidth = 2;
			context.setLineDash([6, 4]);
			context.beginPath();
			context.moveTo(splitX, 0);
			context.lineTo(splitX, height);
			context.stroke();
			context.beginPath();
			context.arc(splitX, height / 2, 9, 0, Math.PI * 2);
			context.fillStyle = 'rgba(255,255,255,0.92)';
			context.fill();
			context.lineWidth = 2;
			context.strokeStyle = 'rgba(0,0,0,0.45)';
			context.setLineDash([]);
			context.stroke();
			context.restore();
		} else {
			// Normal render (no compare)
			context.save();
			context.translate(width / 2 + translateX, height / 2 + translateY);
			context.scale(flipH ? -zoom : zoom, flipV ? -zoom : zoom);
			context.rotate((rotation * Math.PI) / 180);

			const filterString = buildFilterString(activeFilters);
			if (filterString) context.filter = filterString;
			drawSourceImage(context, imageElement, drawCrop, true);
			drawBlurRegions(
				context,
				imageElement,
				Array.isArray(blurRegions) ? (blurRegions as BlurRegion[]) : [],
				drawCrop
			);
			context.restore();
		}
	};

	$effect(() => {
		const image = storeState.imageElement;
		const sharpness = storeState.filters.sharpness ?? 0;
		const clarity = storeState.filters.clarity ?? 0;
		const worker = _filterWorker;
		const failed = workerFailed;
		const strength = sharpness / 72 + clarity / 92;

		if (!image || strength === 0 || typeof document === 'undefined') {
			previewToken += 1;
			untrack(() => {
				sharpenedPreview?.close();
				sharpenedPreview = null;
			});
			return;
		}

		if (!worker && !failed) return;

		const token = ++previewToken;
		const keyFilters = { sharpness, clarity };
		let onMessage: ((event: MessageEvent) => void) | null = null;

		const timer = setTimeout(() => {
			if (token !== previewToken) return;
			const maxEdge = 1600;
			const scale = Math.min(1, maxEdge / Math.max(image.width, image.height));
			const width = Math.max(1, Math.round(image.width * scale));
			const height = Math.max(1, Math.round(image.height * scale));
			const offscreen = document.createElement('canvas');
			offscreen.width = width;
			offscreen.height = height;
			const offscreenContext = offscreen.getContext('2d', { willReadFrequently: true });
			if (!offscreenContext) return;
			offscreenContext.drawImage(image, 0, 0, width, height);
			const imageData = offscreenContext.getImageData(0, 0, width, height);

			const accept = (bitmap: ImageBitmap) => {
				if (token !== previewToken) {
					bitmap.close();
					return;
				}
				untrack(() => {
					sharpenedPreview?.close();
					sharpenedPreview = bitmap;
				});
			};

			if (worker) {
				onMessage = (event: MessageEvent) => {
					const message = event.data as { type?: string; data?: ImageData };
					if (token !== previewToken || message?.type !== 'sharpnessApplied' || !message.data)
						return;
					createImageBitmap(message.data)
						.then(accept)
						.catch((err) => logger.debug('[ImageEditor] Sharpness preview failed', err));
				};
				worker.addEventListener('message', onMessage);
				worker.postMessage(
					{ type: 'applySharpness', imageData, width, height, filters: keyFilters },
					[imageData.data.buffer]
				);
				return;
			}

			void import('./workers/filter.worker')
				.then(({ applySharpness }) => {
					if (token !== previewToken) return;
					const result = applySharpness(imageData, width, height, keyFilters);
					return createImageBitmap(result).then(accept);
				})
				.catch((err) => logger.debug('[ImageEditor] Sharpness preview failed', err));
		}, 48);

		return () => {
			clearTimeout(timer);
			if (onMessage && worker) worker.removeEventListener('message', onMessage);
		};
	});

	onMount(() => {
		mounted = true;

		// Initialize Web Worker for filter processing (offloads sharpness to background thread)
		try {
			_filterWorker = new Worker(new URL('./workers/filter.worker.ts', import.meta.url), {
				type: 'module'
			});
		} catch (err) {
			workerFailed = true;
			logger.debug('[ImageEditor] Filter worker unavailable', err);
		}

		if (containerRef) {
			resizeObserver = new ResizeObserver((entries) => {
				for (const entry of entries) {
					const { width, height } = entry.contentRect;
					if (width > 0 && height > 0) {
						containerWidth = width;
						containerHeight = height;
						imageEditorStore.state.canvasSize = { width, height };
					}
				}
			});
			resizeObserver.observe(containerRef);
		}

		return () => {
			resizeObserver?.disconnect();
			_filterWorker?.terminate();
			sharpenedPreview?.close();
		};
	});
</script>

<div
	class="editor-canvas-wrapper relative flex-1 overflow-hidden transition-all duration-300 ease-in-out focus-within:outline-none min-h-0 h-full bg-(--editor-canvas-bg,var(--editor-chrome-bg,#0a0a0a)) border-none rounded-none shadow-none outline-none"
	role="region"
	aria-label="Image editor canvas - pan with mouse, zoom with wheel"
	aria-busy={isLoading}
	bind:this={containerRef}
>
	<!-- svelte-canvas component -->
	<button
		class="canvas-container block h-full w-full border-0 p-0 text-start focus:outline-none select-none touch-none bg-(--editor-canvas-bg,var(--editor-chrome-bg,#0a0a0a)) bg-none border-none rounded-none shadow-none outline-none focus-visible:outline-none {compareHover ||
		compareDragging
			? 'cursor-ew-resize'
			: 'cursor-grab active:cursor-grabbing'} {isDragging ? 'bg-primary-500/10' : ''}"
		class:border-2={isDragging}
		class:border-tertiary-500={isDragging}
		class:dark:border-primary-500={isDragging}
		class:border-dashed={isDragging}
		class:dark:bg-primary-900={isDragging}
		ondragover={handleDragOver}
		ondragleave={handleDragLeave}
		ondrop={handleDrop}
		onmousedown={handleMouseDown}
		onmousemove={handleMouseMove}
		onmouseup={handleMouseUp}
		onmouseleave={handleMouseUp}
		onwheel={handleWheel}
		ontouchstart={handleTouchStart}
		ontouchmove={handleTouchMove}
		ontouchend={handleTouchEnd}
		ontouchcancel={handleTouchEnd}
		aria-label="Interactive image canvas. Drag to pan, scroll to zoom, drag the compare line to wipe."
	>
		{#if containerWidth > 0 && containerHeight > 0}
			<Canvas
				width={containerWidth}
				height={containerHeight}
				autoplay={false}
				contextSettings={{ alpha: false }}
			>
				<Layer render={renderImage} />
				<!-- Additional layers for widgets can be added here or via children snippet -->
				{@render children?.()}
			</Canvas>
		{/if}
	</button>

	<!-- Visual Feedback for Container Issues -->
	{#if mounted && (containerWidth === 0 || containerHeight === 0)}
		<div
			class="absolute inset-0 flex items-center justify-center bg-warning-500/90 dark:bg-warning-900/90 z-30 pointer-events-none"
		>
			<div class="text-center p-4">
				<iconify-icon icon="mdi:alert" width="32" class="text-warning-600 mb-2"></iconify-icon>
				<p class="text-sm text-warning-600 dark:text-warning-400">
					Canvas container has no size. Check parent layout.
				</p>
				<p class="text-xs text-warning-600 dark:text-warning-400 mt-1">
					Size: {containerWidth}×{containerHeight}
				</p>
			</div>
		</div>
	{/if}

	<!-- Empty state overlay - shown when no image -->
	{#if !hasImage}
		<div
			class="empty-state pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-[rgba(8,8,8,0.5)] backdrop-blur-lg"
		>
			<div
				class="empty-state-content flex max-w-md flex-col items-center gap-6 p-8 text-center max-md:p-6"
			>
				<div
					class="empty-icon flex h-20 w-20 items-center justify-center rounded-full bg-surface-200 ring-4 ring-surface-300 dark:bg-surface-700 dark:ring-surface-600 max-md:h-16 max-md:w-16"
				>
					<iconify-icon
						icon="mdi:image-plus"
						width="48"
						class="text-surface-400 dark:text-surface-500"
					></iconify-icon>
				</div>
				<div class="empty-text">
					<h3
						class="mb-2 text-lg font-medium text-surface-600 dark:text-surface-400 max-md:text-base"
					>
						No Image Selected
					</h3>
					<p class="text-sm text-surface-500 dark:text-surface-50 max-md:text-xs">
						Upload an image to start editing
					</p>
				</div>

				<div class="pointer-events-auto">
					<Button
						variant="tertiary"
						onclick={() => onupload?.()}
						aria-label="Upload image"
						class="gap-2"
					>
						<iconify-icon icon="mdi:upload" width="20"></iconify-icon>
						<span>Upload Image</span>
					</Button>
				</div>

				<div class="empty-hints flex flex-col gap-2 mt-2">
					<div class="hint-item flex items-center justify-center gap-2">
						<iconify-icon icon="mdi:gesture-tap" width="16" class="text-surface-400"></iconify-icon>
						<span class="text-xs text-surface-500 dark:text-surface-50 max-md:text-[10px]">
							Drag & drop supported
						</span>
					</div>
					<div class="hint-item flex items-center justify-center gap-2">
						<iconify-icon icon="mdi:file-image" width="16" class="text-surface-400"></iconify-icon>
						<span class="text-xs text-surface-500 dark:text-surface-50 max-md:text-[10px]">
							PNG, JPG, WebP, GIF
						</span>
					</div>
				</div>
			</div>
		</div>
	{/if}

	<!-- Loading overlay -->
	{#if (hasImage && !mounted) || isLoading}
		<div
			class="loading-overlay absolute inset-0 flex flex-col items-center justify-center gap-3 bg-surface-500/80 backdrop-blur-sm dark:bg-surface-900/80 z-20"
			transition:fade={{ duration: 200 }}
		>
			<div
				class="loading-spinner flex h-12 w-12 items-center justify-center rounded-full bg-white shadow-lg dark:bg-surface-800"
			>
				<iconify-icon
					icon="mdi:loading"
					width="32"
					class="animate-spin text-tertiary-500 dark:text-primary-500"
				></iconify-icon>
			</div>
			<span class="text-sm text-surface-600 dark:text-surface-400">{loadingMessage}</span>

			<!-- Add progress bar if available -->
			{#if loadingProgress !== undefined}
				<div class="w-64 h-2 bg-surface-200 dark:bg-surface-700 rounded-full overflow-hidden mt-2">
					<div
						class="h-full bg-tertiary-500 dark:bg-primary-500 transition-all duration-300"
						style="width: {loadingProgress}%"
					></div>
				</div>
			{/if}
		</div>
	{/if}
</div>

<style>
	.editor-canvas-wrapper :global(canvas) {
		display: block;
		border: none;
		border-radius: 0;
		outline: none;
	}
</style>
