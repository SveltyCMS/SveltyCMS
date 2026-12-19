<!--
@file src/components/emails/welcome-user.svelte
@component
**welcomeUser Email component to send welcome email to new user signup**
-->

<script lang="ts">
	// @ts-nocheck

	import {
		welcomeuser_discussion1,
		welcomeuser_discussion2,
		welcomeuser_headless,
		welcomeuser_username
	} from '@src/paraglide/messages';
	import { publicEnv } from '@src/stores/global-settings.svelte';
	import { locale } from '@src/stores/locale-store.svelte';
	import {
		Body,
		Button,
		Container,
		Head,
		Heading,
		Hr,
		Html,
		Img,
		Link,
		Preview,
		Section,
		Text
	} from '@better-svelte-email/components';
	import { dev } from '$app/env';

	interface Props {
		hostLink?: string;
		languageTag?: string;
		username?: string;
	}

	const {
		username = '',
		hostLink = dev ? publicEnv.HOST_DEV : publicEnv.HOST_PROD,
		languageTag = locale.systemLanguage
	}: Props = $props();

	// Production host logo when configured; otherwise the same-origin static asset.
	// A cross-origin GitHub fallback is blocked by COEP inside the sandboxed
	// email-preview iframe, so the preview could never show the real logo.
	const logoSrc = publicEnv?.HOST_PROD ? `${publicEnv.HOST_PROD}/SveltyCMS.png` : '/SveltyCMS.png';
</script>

<Html lang={languageTag}>
	<Head>
		<title>Welcome to SveltyCMS</title>
	</Head>

	<Preview preview="Welcome to SveltyCMS - Your journey begins here!" />

	<Body>
		<Container>
			<!-- Header Section -->
			<Section>
				<Link href={dev ? publicEnv.HOST_DEV : publicEnv.HOST_PROD}>
					<Img
						src={logoSrc}
						alt={`${publicEnv.SITE_NAME} logo`}
						width="150"
						height="auto"
						style="margin-left: auto; margin-right: auto; display: block;"
					/>
				</Link>
			</Section>

			<!-- Main Content -->
			<Section>
				<Heading as="h1">
					<center>
						Welcome to <strong>
							Svelty<span style="color:#22c55e;font-weight:bold;">CMS</span>
						</strong>
					</center>
				</Heading>
				<Text>
					<strong><center>A SvelteKit-powered flexible Headless CMS</center></strong>
				</Text>

				<Text>{welcomeuser_username({ username: username || 'Anonymous' })}</Text>

				<Text>{welcomeuser_headless()}</Text>

				<Text>{welcomeuser_discussion1()}</Text>
				<Link href="https://github.com/SveltyCMS/SveltyCMS/discussions">
					<center>{welcomeuser_discussion2()}</center>
				</Link>

				<Text>
					Thank you for choosing <strong>
						Svelty<span style="color:#22c55e;font-weight:bold;">CMS</span>
					</strong>!
				</Text>

				<!-- CTA Button -->
				<Section>
					<center>
						<Button
							href={hostLink}
							pX={24}
							pY={12}
							style="background-color: #22c55e; color: #fff; border-radius: 8px; min-width: 200px; font-weight: bold; font-size: 18px; display: inline-block;"
						>
							Go to SveltyCMS
						</Button>
					</center>
				</Section>

				<Hr></Hr>

				<!-- Footer -->
				<Section>
					<Text style="text-align: center; font-weight: bold; font-size: 16px;">
						<Link href="https://SveltyCMS.com">
							Your <span style="color:#111;">Svelty</span><span
								style="color:#22c55e;font-weight:bold;"
							>
								CMS
							</span>
							team
						</Link>
					</Text>
				</Section>
			</Section>
		</Container>
	</Body>
</Html>
