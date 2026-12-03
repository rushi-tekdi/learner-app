import React, { useState, useRef, useEffect } from 'react';
import {
  View,
  ActivityIndicator,
  StyleSheet,
  BackHandler,
} from 'react-native';
import WebView from 'react-native-webview';
import SafeAreaWrapper from '../../components/SafeAreaWrapper/SafeAreaWrapper';
import BackHeader from '../../components/Layout/BackHeader';
import { getDataFromStorage } from '../../utils/JsHelper/Helper';
import Config from 'react-native-config';

// Serialises a value into a JS string literal. JSON.stringify handles quoting and
// escaping; U+2028/U+2029 are legal in JSON but were illegal in JS string literals
// before ES2019, so they are escaped explicitly. Same helper as the profile/plp/survey
// WebViews — all four seed the same origin's localStorage.
const jsString = (value) =>
  JSON.stringify(String(value))
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');

// The learner web app renders its own header (MUI AppBar, class MuiAppBar-root — the
// hamburger menu, Pratham logo and language picker) and its site-wide footer on every
// route, /support-request included. There's no query param the web app checks to
// suppress them for an embedded WebView, so they're hidden here on the native side
// instead of touching the web app. Same approach as CampToClubSurveyWebViewScreen —
// see that file for the fuller explanation of the AppBar ancestor walk and why a
// MutationObserver is used instead of a fixed delay. Two things differ on this page:
//
//  - The learner footer is position:fixed and is preceded by its own aria-hidden
//    spacer Box that reserves the strip's height OUTSIDE the <footer> element, so
//    hiding <footer> alone leaves a blank band at the bottom. The spacer is collapsed
//    too.
//  - The page's own in-content back arrow (KeyboardBackspaceOutlinedIcon next to
//    "We're Here to Help") calls window.history.back(), which has nothing to go back
//    to here since this is the WebView's first page — the native BackHeader above is
//    the real way out. Unlike the survey list's, it is a plain Box (a div) rather
//    than a <button>, so it is reached via parentElement, not closest('button'); and
//    with no second page to return from, it stays hidden throughout.
const HIDE_WEB_CHROME_SCRIPT = `
  (function() {
    function ensureChromeHiddenStyle() {
      if (!document.getElementById('rn-hide-web-chrome')) {
        var style = document.createElement('style');
        style.id = 'rn-hide-web-chrome';
        style.innerHTML = 'header.MuiAppBar-root { display: none !important; } footer { display: none !important; }';
        (document.head || document.documentElement).appendChild(style);
      }
    }

    // Walk up from the AppBar hiding every ancestor box that still reserves height,
    // not just its immediate parent (stops short of the shared root box, which also
    // holds the actual page content as a sibling).
    function hideAppBarAncestors() {
      var appBar = document.querySelector('header.MuiAppBar-root');
      var ancestor = appBar ? appBar.parentElement : null;
      var hops = 0;
      while (ancestor && hops < 3) {
        ancestor.style.setProperty('display', 'none', 'important');
        ancestor.style.setProperty('min-height', '0', 'important');
        ancestor.style.setProperty('height', '0', 'important');
        ancestor = ancestor.parentElement;
        hops += 1;
      }
    }

    // The footer's spacer sits immediately before it and is aria-hidden with no
    // children of its own, so collapsing it cannot take real content with it.
    function collapseFooterSpacer() {
      var footer = document.querySelector('footer');
      var spacer = footer ? footer.previousElementSibling : null;
      if (spacer && spacer.getAttribute('aria-hidden') === 'true' && !spacer.children.length) {
        spacer.style.setProperty('display', 'none', 'important');
        spacer.style.setProperty('height', '0', 'important');
      }
    }

    // Returns the arrow's wrapper so applyAll can reach the title row it sits in.
    function hideInContentBackArrow() {
      var backIcon = document.querySelector('svg[data-testid="KeyboardBackspaceOutlinedIcon"]');
      var backBox = backIcon ? backIcon.parentElement : null;
      if (backBox) {
        backBox.style.setProperty('display', 'none', 'important');
      }
      return backBox;
    }

    // The heading's left offset came from the back arrow's own margin (ml: 1rem on the
    // web side), so hiding the arrow left "We're Here to Help" flush against the screen
    // edge; and scrollIntoView aligns the row's top with the viewport, leaving nothing
    // above it. Padding on the row itself restores both — it is inside the border box,
    // so scrollIntoView keeps the top padding visible.
    function spaceTitleRow(titleRow) {
      titleRow.style.setProperty('padding-left', '1rem', 'important');
      titleRow.style.setProperty('padding-right', '1rem', 'important');
      titleRow.style.setProperty('padding-top', '1rem', 'important');
    }

    // Scroll to the heading at most once per page view — otherwise every DOM mutation
    // on the same page would keep yanking the user's scroll position back to the top.
    var scrolledForPath = null;
    function applyAll() {
      ensureChromeHiddenStyle();
      hideAppBarAncestors();
      collapseFooterSpacer();

      var backBox = hideInContentBackArrow();
      var titleRow = backBox ? backBox.parentElement : null;
      if (!titleRow) {
        return;
      }
      spaceTitleRow(titleRow);

      if (scrolledForPath !== window.location.pathname) {
        titleRow.scrollIntoView({ block: 'start' });
        scrolledForPath = window.location.pathname;
      }
    }

    applyAll();

    // One observer persists for the lifetime of the WebView; re-injecting this
    // script on every load/navigation must not create a second one.
    if (!window.__rnSupportChromeObserver) {
      window.__rnSupportChromeObserver = new MutationObserver(applyAll);
      window.__rnSupportChromeObserver.observe(document.documentElement, {
        childList: true,
        subtree: true,
      });
    }
  })();
  true;
`;

const buildInjectedJavaScript = (entries) => {
  const statements = Object.entries(entries).map(([key, value]) =>
    value === null || value === undefined || value === ''
      ? `window.localStorage.removeItem(${jsString(key)});`
      : `window.localStorage.setItem(${jsString(key)}, ${jsString(value)});`
  );

  return `
    (function() {
      try {
        ${statements.join('\n        ')}
        console.log('[BeforeLoad] support request WebView localStorage seeded');
      } catch (error) {
        console.error('[BeforeLoad] Error seeding support request WebView:', error);
      }
    })();
    ${HIDE_WEB_CHROME_SCRIPT}
  `;
};

const SupportRequestWebViewScreen = () => {
  const [loading, setLoading] = useState(true);
  const [canGoBack, setCanGoBack] = useState(false);
  const [injectedJavaScript, setInjectedJavaScript] = useState(null);
  const webViewRef = useRef(null);

  // ?src=android is what the web page uses to label tickets as coming from the mobile
  // app — it must survive any change to this URL.
  const url = `${Config.LEARNER_PLP_LINK}/support-request?src=android`;

  // No user id / name / email is passed in the URL on purpose: the page reads the login
  // token out of localStorage and exchanges it server-side for a short-lived signed
  // token, so identity is derived on the server and anything sent here is ignored.
  // As with the profile form, every key has to be seeded before the page loads, and the
  // values come from AsyncStorage — hence the WebView is not rendered until the
  // injection script is built.
  useEffect(() => {
    const buildInjection = async () => {
      try {
        const tenantData = JSON.parse(
          (await getDataFromStorage('tenantData')) || 'null'
        );
        const preferredLanguage = await getDataFromStorage('preferred_language');
        const tenantId =
          tenantData?.[0]?.tenantId ||
          (await getDataFromStorage('userTenantid')) ||
          '';

        setInjectedJavaScript(
          buildInjectedJavaScript({
            isAndroidApp: 'yes',
            token: await getDataFromStorage('Accesstoken'),
            // The web app reads refreshTokenForAndroid first and writes the rotated
            // value back to it after a 401 refresh.
            refreshTokenForAndroid: await getDataFromStorage('refreshToken'),
            userId: await getDataFromStorage('userId'),
            tenantId: tenantId,
            uiConfig: await getDataFromStorage('uiConfig'),
            userProgram: tenantData?.[0]?.tenantName || '',
            academicYearId: await getDataFromStorage('academicYearId'),
            preferred_language: preferredLanguage,
            lang: preferredLanguage,
          })
        );
      } catch (error) {
        console.error('Error building support request WebView injection:', error);
      }
    };

    buildInjection();
  }, []);

  // Hardware back navigates inside the page first (e.g. back out of "My Tickets", or
  // out of the embedded Apps Script iframe) and only leaves the screen once the WebView
  // has nothing left to go back to.
  useEffect(() => {
    const backAction = () => {
      if (canGoBack && webViewRef.current) {
        webViewRef.current.goBack();
        return true;
      }
      return false;
    };

    const backHandler = BackHandler.addEventListener(
      'hardwareBackPress',
      backAction
    );

    return () => backHandler.remove();
  }, [canGoBack]);

  return (
    <SafeAreaWrapper>
      {/* No title — the support desk renders its own heading. */}
      <BackHeader />
      <View style={styles.container}>
        <View style={styles.webviewContainer}>
          {(loading || !injectedJavaScript) && (
            <View style={styles.loader}>
              <ActivityIndicator size="large" color="#0000ff" />
            </View>
          )}
          {injectedJavaScript && (
            <WebView
              ref={webViewRef}
              source={{ uri: url }}
              originWhitelist={['*']}
              injectedJavaScriptBeforeContentLoaded={injectedJavaScript}
              // The credential-seeding half of injectedJavaScriptBeforeContentLoaded is
              // deliberately not re-run after load (see ProfileWebViewScreen) — it would
              // overwrite a token the web app rotated during the session. The chrome
              // script carries no credentials, so it is safe to re-apply on load and on
              // every in-app navigation below, same as CampToClubSurveyWebViewScreen.
              injectedJavaScript={HIDE_WEB_CHROME_SCRIPT}
              onLoad={() => {
                setLoading(false);
                if (webViewRef.current) {
                  webViewRef.current.injectJavaScript(HIDE_WEB_CHROME_SCRIPT);
                }
              }}
              onNavigationStateChange={(navState) => {
                setCanGoBack(navState.canGoBack);
                if (webViewRef.current) {
                  webViewRef.current.injectJavaScript(HIDE_WEB_CHROME_SCRIPT);
                }
              }}
              // No onShouldStartLoadWithRequest / link interception here on purpose: the
              // page embeds a Google Apps Script app in a nested iframe
              // (script.google.com → script.googleusercontent.com), and intercepting
              // loads would break it. The "Google Drive link" field is a plain text
              // input, so nothing needs to treat it as a link either.
              style={styles.webview}
              startInLoadingState={true}
              // REQUIRED. Off by default; without it the page cannot read the login
              // token from localStorage and always shows "We could not open the support
              // desk", with nothing in the logs explaining why.
              domStorageEnabled={true}
              javaScriptEnabled={true}
              renderLoading={() => (
                <View style={styles.loader}>
                  <ActivityIndicator size="large" color="#0000ff" />
                </View>
              )}
            />
          )}
        </View>
      </View>
    </SafeAreaWrapper>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: 'white',
  },
  webviewContainer: {
    flex: 1,
  },
  loader: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: 'white',
    zIndex: 1,
  },
  webview: {
    flex: 1,
  },
});

export default SupportRequestWebViewScreen;
