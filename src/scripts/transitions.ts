/**
 * Swup wiring. This follows Fuwari's model: flip the layout class at
 * `visit:start`, keep a tall temporary page tail while Swup's scroll plugin
 * animates back to the top, and let the 700ms CSS transforms run on their own
 * clock. No custom scroll writer and no transform/scroll handoff.
 */
import { BANNER_HEIGHT, BANNER_HEIGHT_HOME } from "@constants";
import { isMainHomePage, pathFromUrl } from "../utils/route-utils";
import {
	cancelEnhancements,
	scheduleEnhancements,
} from "./page-enhancements";
import { notifyLayoutSettled } from "./runtime/layout-events";
import { setScrollTweening } from "./runtime/motion-state";
import "./runtime/comment-boot";

interface Visit {
	to: { url: string; hash?: string; document?: Document };
}

const HOME_CLASS = "lg:is-home";
const STICKY_SIDEBAR_IDS = ["sidebar-sticky", "right-sidebar-sticky"];

/** The committed page, not the transition-time home class state. */
let contentIsHome = document.body.classList.contains(HOME_CLASS);

function isHomeVisit(visit: Visit): boolean {
	return isMainHomePage(pathFromUrl(visit.to.url));
}

function setBodyHome(isHome: boolean): void {
	document.body.classList.toggle(HOME_CLASS, isHome);
}

function setNavbarHome(isHome: boolean): void {
	document.getElementById("navbar")?.setAttribute(
		"data-is-home",
		String(isHome),
	);
}

/**
 * Mobile hides the banner on content pages. Apply it at `content:replace`,
 * when the old DOM is gone and the new content is still invisible.
 */
function setBannerVisibility(isHome: boolean): void {
	// Desktop does not hide the banner on content pages. Skipping the class
	// mutation keeps the composited banner layer untouched during the swap.
	if (window.innerWidth >= 1280) return;

	document
		.getElementById("banner-wrapper")
		?.classList.toggle("mobile-hide-banner", !isHome);
	document
		.querySelector<HTMLElement>(".main-panel")
		?.classList.toggle("mobile-main-no-banner", !isHome);
}

// ── Scroll-driven chrome ───────────────────────────────────────────────────
function getScrollY(): number {
	// Cached viewport value; never fall back to a layout-reading scrollTop.
	return window.scrollY;
}

let lastSemifullFade = "";

/**
 * `semi` / `full`: transparent only at the top of the home page.
 * `semifull`: fully transparent at the top, fading to translucent as the
 * first 50px are scrolled. Everywhere else the navbar is the solid card.
 */
function updateNavbarChrome(scrollY: number): void {
	const navbar = document.getElementById("navbar");
	if (!navbar) return;

	const bannerEnabled = document.body.classList.contains("enable-banner");
	const isHome = navbar.getAttribute("data-is-home") === "true";
	const mode = navbar.getAttribute("data-transparent-mode");
	const scrolled = !bannerEnabled || !isHome || scrollY >= 50;

	navbar.classList.toggle("scrolled", scrolled);

	if (mode !== "semifull") {
		if (lastSemifullFade !== "") {
			navbar.style.removeProperty("--semifull-fade");
			lastSemifullFade = "";
		}
		return;
	}

	const fade = String(
		isHome && bannerEnabled ? Math.min(1, scrollY / 50) : 1,
	);
	if (fade === lastSemifullFade) return;
	lastSemifullFade = fade;
	navbar.style.setProperty("--semifull-fade", fade);
}

function updateScrollChrome(scrollY = getScrollY()): void {
	const bannerEnabled = document.body.classList.contains("enable-banner");
	const bannerHeight = window.innerHeight * (BANNER_HEIGHT / 100);

	document
		.getElementById("back-to-top-btn")
		?.classList.toggle("hide", scrollY <= bannerHeight);

	updateNavbarChrome(scrollY);

	if (!bannerEnabled) return;

	document
		.getElementById("toc-wrapper")
		?.classList.toggle("toc-hide", scrollY <= bannerHeight);

	const isHome =
		document.body.classList.contains(HOME_CLASS) &&
		window.innerWidth >= 1024;
	const navbarHeight = isHome ? BANNER_HEIGHT_HOME : BANNER_HEIGHT;
	const threshold = window.innerHeight * (navbarHeight / 100) - 88;
	document
		.getElementById("navbar-wrapper")
		?.classList.toggle("navbar-hidden", scrollY >= threshold);
}

let scrollScheduled = false;

function onScroll(): void {
	// The banner transform owns the visual motion. Recomputing navbar, TOC and
	// back-to-top state on every scroll frame dirties the same root layer under
	// the composited banner; apply the final state once layout settles.
	if (document.documentElement.classList.contains("is-layout-moving")) return;
	if (scrollScheduled) return;
	scrollScheduled = true;
	requestAnimationFrame(() => {
		scrollScheduled = false;
		updateScrollChrome();
	});
}

// ── Swup hooks ─────────────────────────────────────────────────────────────
let hooksRegistered = false;
let activeVisit: Visit | null = null;
let contentDelayCleared = false;
let heightExtendTimer: ReturnType<typeof setTimeout> | undefined;
let finishLayoutCleanup: (() => void) | null = null;

function setLayoutMoving(moving: boolean): void {
	document.documentElement.classList.toggle("is-layout-moving", moving);
}

/**
 * A sidebar pinned on the home page has its rendered position held at 1rem by
 * `sticky top` plus the grid's own translate: `top = 1rem - extend` and the
 * grid starts at `translateY(extend)`. Animating both on the same clock keeps
 * the sum constant, but `top` is a layout property: the sticky group is
 * repainted through a changing layout offset while the grid moves on the
 * compositor, which can shimmer at high refresh rates.
 *
 * For a group that is pinned and stays pinned after the destination top is
 * applied (home -> content), snap `top` to its destination and compensate the
 * outgoing grid translate with a compositor transform instead. The CSS
 * animation runs on the same clock as the grid transform, so the rendered pin
 * is constant without a per-frame layout animation. Unpinned groups are left
 * on the normal `top` path; they are not held against the edge.
 */
function prepareStickySlide(isHome: boolean): void {
	// Only home -> content: the destination offset is higher, so a group that
	// is pinned now is still pinned after the snap. The reverse direction can
	// release a pinned group immediately and needs the animated `top`.
	if (isHome) return;
	if (document.documentElement.classList.contains("is-layout-moving")) return;

	const grid = document.getElementById("main-grid");
	if (!grid) return;

	const rootStyle = getComputedStyle(document.documentElement);
	const gridShift =
		new DOMMatrixReadOnly(getComputedStyle(grid).transform).m42;
	const destinationTop = Number.parseFloat(rootStyle.fontSize) || 16;

	for (const id of STICKY_SIDEBAR_IDS) {
		const element = document.getElementById(id);
		if (!element) continue;
		element.removeAttribute("data-sticky-slide");

		const rect = element.getBoundingClientRect();
		const top = Number.parseFloat(getComputedStyle(element).top) || 0;
		const localTop = rect.top - gridShift;
		// Two-sided: a bottom-clamped group can sit above the top inset, and
		// must not be mistaken for a top-pinned one. Only the actual top
		// clamp can be replaced by the compositor compensation.
		const pinned = Math.abs(localTop - top) <= 2;
		if (pinned && localTop <= destinationTop + 2) {
			element.setAttribute("data-sticky-slide", "home-to-content");
		}
	}
}

function clearStickySlide(): void {
	for (const id of STICKY_SIDEBAR_IDS) {
		document.getElementById(id)?.removeAttribute("data-sticky-slide");
	}
}

function showPageHeightExtend(show: boolean): void {
	clearTimeout(heightExtendTimer);
	const element = document.getElementById("page-height-extend");
	if (!element) return;
	if (show) {
		element.classList.remove("hidden");
		return;
	}
	heightExtendTimer = setTimeout(() => {
		element.classList.add("hidden");
		document
			.getElementById("toc-wrapper")
			?.classList.remove("is-toc-deferred");
	}, 200);
}

function finishLayoutNow(): void {
	finishLayoutCleanup?.();
	finishLayoutCleanup = null;
	setLayoutMoving(false);
	clearStickySlide();
	setNavbarHome(document.body.classList.contains(HOME_CLASS));
	updateScrollChrome(getScrollY());
	notifyLayoutSettled();
}

function settle(): void {
	if (!document.documentElement.classList.contains("is-layout-moving")) {
		finishLayoutNow();
		return;
	}
	if (finishLayoutCleanup) return;
	const grid = document.getElementById("main-grid");
	if (!grid) {
		finishLayoutNow();
		return;
	}
	const onEnd = (event: TransitionEvent) => {
		if (event.target !== grid || event.propertyName !== "transform") return;
		finishLayoutNow();
	};
	grid.addEventListener("transitionend", onEnd);
	finishLayoutCleanup = () => grid.removeEventListener("transitionend", onEnd);
	if (
		!grid
			.getAnimations()
			.some(
				(animation) =>
					animation instanceof CSSTransition &&
					animation.transitionProperty === "transform",
			)
	) {
		finishLayoutNow();
	}
}

function setup(swup: NonNullable<Window["swup"]>): void {
	if (hooksRegistered) return;
	hooksRegistered = true;

	swup.hooks.on("visit:start", (visit: Visit) => {
		activeVisit = visit;
		cancelEnhancements();
		const wasHome = document.body.classList.contains(HOME_CLASS);
		const isHome = isHomeVisit(visit);
		const layoutSlides =
			wasHome !== isHome &&
			window.matchMedia("(min-width: 1280px)").matches;

		document
			.getElementById("toc-wrapper")
			?.classList.add("is-toc-deferred");

		if (!contentDelayCleared && !layoutSlides) {
			const grid = document.getElementById("main-grid");
			if (grid) {
				grid.style.setProperty("--content-delay", "0ms");
				contentDelayCleared = true;
			}
		}

		if (layoutSlides) prepareStickySlide(isHome);
		setBodyHome(isHome);
		setLayoutMoving(layoutSlides);
		showPageHeightExtend(true);
	}, { priority: 10 });

	swup.hooks.before("content:replace", (visit: Visit) => {
		const incoming = visit.to.document;
		if (!incoming) return;

		incoming
			.querySelectorAll("#swup-container .onload-animation")
			.forEach((element) => element.classList.remove("onload-animation"));

		incoming.querySelectorAll("#swup-container img").forEach((image) => {
			if (!image.hasAttribute("loading")) {
				image.setAttribute("loading", "lazy");
			}
			if (!image.hasAttribute("decoding")) {
				image.setAttribute("decoding", "async");
			}
		});
	});

	swup.hooks.on("content:replace", (visit: Visit) => {
		const isHome = isHomeVisit(visit);
		contentIsHome = isHome;
		setBannerVisibility(contentIsHome);
	});

	swup.hooks.on("animation:in:end", () => {
		settle();
		scheduleEnhancements();
	});

	swup.hooks.on("visit:end", (visit: Visit) => {
		settle();
		showPageHeightExtend(false);
		if (activeVisit === visit) activeVisit = null;
	});

	// The ScrollPlugin owns the spring. Mirror its lifetime for deferred TOC
	// work, exactly as the previous local spring did.
	swup.hooks.on("scroll:start", () => setScrollTweening(true));
	swup.hooks.on("scroll:end", () => setScrollTweening(false));

	swup.hooks.on("visit:abort", (visit: Visit) => {
		if (activeVisit !== visit) return;
		activeVisit = null;
		showPageHeightExtend(false);
		setBodyHome(contentIsHome);
		finishLayoutNow();
	});

}

/**
 * In-page anchors (the TOC) jump instead of animating.
 *
 * `@swup/astro` runs Swup's scroll plugin with `animateScroll`, which walks the
 * page frame by frame. Every content-visibility code block it passes has to be
 * rendered on the way, so a 2300px jump took 1.6s with two stalls of 330ms and
 * 480ms. A single scrollIntoView lands in one frame and keeps scroll-margin-top.
 */
function setupAnchorJumps(): void {
	document.addEventListener(
		"click",
		(event) => {
			if (event.defaultPrevented || event.button !== 0) return;
			if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
			const anchor = (event.target as Element | null)?.closest?.('a[href^="#"]');
			if (!anchor) return;
			const hash = anchor.getAttribute("href");
			if (!hash || hash === "#") return;
			const id = decodeURIComponent(hash.slice(1));
			const target = id ? document.getElementById(id) : null;
			if (!target) return;

			event.preventDefault();
			event.stopPropagation();
			const offset =
				Number.parseFloat(getComputedStyle(target).scrollMarginTop) || 0;
			const top = Math.round(
				window.scrollY + target.getBoundingClientRect().top - offset,
			);
			window.scrollTo({ top, behavior: "auto" });
			history.pushState(history.state, "", hash);
		},
		true,
	);
}

/** Back-to-top is a plain native smooth scroll, like Fuwari. */
function setupBackToTop(): void {
	window.backToTop = () => {
		window.scrollTo({ top: 0, behavior: "smooth" });
	};
}

/** Page scaling only changes on resize; it is not part of a visit. */
function setupPageScaling(): void {
	const pageScaling = window.__themePageScaling;
	if (!pageScaling?.enable || typeof window.__adjustPageScale !== "function") {
		return;
	}
	window.addEventListener("resize", window.__adjustPageScale, {
		passive: true,
	});
	window.addEventListener("orientationchange", window.__adjustPageScale, {
		passive: true,
	});
}

export function initTransitions(): void {
	setupAnchorJumps();
	setupBackToTop();
	setupPageScaling();

	window.addEventListener("scroll", onScroll, { passive: true });
	window.addEventListener(
		"resize",
		() => {
			updateScrollChrome();
			// A resize can change the viewport category (>= 1280 or not), so
			// re-sync the mobile class from the committed content. Using
			// `body.is-home` here would apply the next page's layout as soon as
			// the visit starts, moving `.main-panel` mid-fade.
			setBannerVisibility(contentIsHome);
		},
		{ passive: true },
	);

	updateScrollChrome();
	setBannerVisibility(contentIsHome);

	if (window.swup?.hooks) {
		setup(window.swup);
	} else {
		document.addEventListener("swup:enable", () => {
			if (window.swup?.hooks) setup(window.swup);
		});
	}
}
