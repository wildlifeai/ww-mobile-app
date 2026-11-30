// Sanity setup loaded

// The built-in matchers (toBeOnTheScreen, toBeDisabled, ...) need no import here: since
// RNTL 13, importing anything from @testing-library/react-native registers them for Jest
// and declares their types for the whole tsc program.

// Setup fake timers and handle resetMocks: true
beforeEach(() => {
    jest.useFakeTimers();

    // Restore standard mock implementations that might be cleared by resetMocks: true
    const { createClient } = require("@supabase/supabase-js");
    if (createClient.mockImplementation) {
        createClient.mockImplementation(() => ({
            auth: {
                getSession: jest.fn(() => Promise.resolve({ data: { session: null }, error: null })),
                getUser: jest.fn(() => Promise.resolve({ data: { user: null }, error: null })),
                onAuthStateChange: jest.fn(() => ({ data: { subscription: { unsubscribe: jest.fn() } } })),
                signInWithPassword: jest.fn(() => Promise.resolve({ data: { user: {}, session: {} }, error: null })),
                signUp: jest.fn(() => Promise.resolve({ data: { user: {}, session: {} }, error: null })),
                signOut: jest.fn(() => Promise.resolve({ error: null })),
                verifyOtp: jest.fn(() => Promise.resolve({ data: { session: null, user: null }, error: null })),
                setSession: jest.fn(() => Promise.resolve({ data: { session: null, user: null }, error: null })),
                updateUser: jest.fn(() => Promise.resolve({ data: { user: null }, error: null })),
            },
            from: jest.fn(() => ({
                select: jest.fn().mockReturnThis(),
                eq: jest.fn().mockReturnThis(),
                neq: jest.fn().mockReturnThis(),
                in: jest.fn().mockReturnThis(),
                order: jest.fn().mockReturnThis(),
                limit: jest.fn().mockReturnThis(),
                is: jest.fn().mockReturnThis(),
                gt: jest.fn().mockReturnThis(),
                single: jest.fn().mockResolvedValue({ data: null, error: null }),
                maybeSingle: jest.fn().mockResolvedValue({ data: null, error: null }),
                insert: jest.fn().mockReturnThis(),
                update: jest.fn().mockReturnThis(),
                upsert: jest.fn().mockReturnThis(),
                delete: jest.fn().mockReturnThis(),
                then: jest.fn((resolve) => resolve({ data: null, error: null })),
            })),
            rpc: jest.fn().mockResolvedValue({ data: null, error: null }),
            removeAllChannels: jest.fn().mockResolvedValue([]),
            channel: jest.fn(() => ({
                subscribe: jest.fn(),
                on: jest.fn().mockReturnThis(),
            })),
        }));
    }

    const supabaseService = require("../../src/services/supabase");
    // A suite that unmocks the client and the service talks to a real backend
    // (tests/integration/cloud-dev, #489), and a real createClient() with no
    // URL throws, so neither is touched there.
    if (createClient.mockImplementation && supabaseService.getSupabaseClient.mockImplementation) {
        const mockClient = createClient();
        supabaseService.getSupabaseClient.mockImplementation(() => mockClient);
        supabaseService.initializeSupabaseClient.mockImplementation(() => Promise.resolve(mockClient));
        supabaseService.reconnectSupabase.mockImplementation(() => Promise.resolve(mockClient));
    }
});

afterEach(() => {
    jest.runOnlyPendingTimers();
    jest.useRealTimers();
    jest.clearAllMocks();
});

// Mock AsyncStorage
jest.mock("@react-native-async-storage/async-storage", () => ({
    setItem: jest.fn(),
    getItem: jest.fn(),
    removeItem: jest.fn(),
    clear: jest.fn(),
    getAllKeys: jest.fn(),
    multiGet: jest.fn(),
    multiSet: jest.fn(),
    multiRemove: jest.fn(),
}));

// Mock NativeModules
import { NativeModules } from "react-native";

// Mock BleManager
NativeModules.BleManager = {
    start: jest.fn(),
    scan: jest.fn(),
    stopScan: jest.fn(),
    connect: jest.fn(),
    disconnect: jest.fn(),
    checkState: jest.fn(),
    startNotification: jest.fn(),
    stopNotification: jest.fn(),
    read: jest.fn(),
    write: jest.fn(),
    writeWithoutResponse: jest.fn(),
    readRSSI: jest.fn(),
    retrieveServices: jest.fn(),
};

// Mock WatermelonDB Bridge
NativeModules.WMDatabaseBridge = {
    initialize: jest.fn(),
    setUp: jest.fn(),
    find: jest.fn(),
    query: jest.fn(),
    count: jest.fn(),
    batch: jest.fn(),
    unsafeResetDatabase: jest.fn(),
    getLocal: jest.fn(),
};

// Mock PlatformConstants
NativeModules.PlatformConstants = {
    forceTouchAvailable: false,
    getConstants: () => ({
        forceTouchAvailable: false,
        reactNativeVersion: { major: 0, minor: 72, patch: 6 },
    }),
};

// Mock React Native Safe Area Context
jest.mock("react-native-safe-area-context", () => ({
    SafeAreaProvider: ({ children }: { children: any }) => children,
    SafeAreaView: ({ children }: { children: any }) => children,
    useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

// Mock React Native Vector Icons
jest.mock("react-native-vector-icons/MaterialIcons", () => "MaterialIcon");
jest.mock("react-native-vector-icons/FontAwesome", () => "FontAwesome");
jest.mock("react-native-vector-icons/MaterialCommunityIcons", () => "MaterialCommunityIcons");

// Mock Expo File System
jest.mock("expo-file-system", () => {
    const documentDirectory = "/mock/documents/";
    return {
        documentDirectory,
        Paths: {
            document: documentDirectory,
            cache: "/mock/cache/",
        },
        Directory: class MockDirectory {
            exists = true;
            uri = "";
            constructor(parent: any, name: string) {
                this.uri = typeof parent === 'string' ? parent + name : parent.uri + "/" + name;
            }
            create = jest.fn();
            delete = jest.fn();
        },
        File: class MockFile {
            exists = true;
            uri = "";
            size = 1000;
            constructor(parent: any, name: string) {
                this.uri = parent.uri + "/" + name;
            }
            delete = jest.fn();
            static downloadFileAsync: any = jest.fn(() => Promise.resolve({ uri: "mock-uri" }));
        },
        downloadAsync: jest.fn(),
        readAsStringAsync: jest.fn(),
        writeAsStringAsync: jest.fn(),
        deleteAsync: jest.fn(),
        getInfoAsync: jest.fn(),
        makeDirectoryAsync: jest.fn(),
        copyAsync: jest.fn(),
        moveAsync: jest.fn(),
    };
});

// Mock Expo Constants
jest.mock("expo-constants", () => ({
    expoConfig: {
        extra: {
            apiBase: "https://test-api.wildlife.com",
        },
    },
}));

// Mock Expo Application
jest.mock("expo-application", () => ({
    nativeApplicationVersion: "1.0.0",
    nativeBuildVersion: "1",
    applicationId: "com.wildlifeai.wildlifewatcher",
}));

// Mock Expo Linking
jest.mock("expo-linking", () => ({
    createURL: jest.fn(() => "wildlifewatcher://"),
    openURL: jest.fn(),
    canOpenURL: jest.fn(() => Promise.resolve(true)),
    addEventListener: jest.fn(() => ({ remove: jest.fn() })),
    useURL: jest.fn(() => "wildlifewatcher://"),
}));
// Mock React Native Reanimated
jest.mock("react-native-reanimated", () => {
    const View = require("react-native").View;
    return {
        Value: jest.fn(),
        event: jest.fn(),
        add: jest.fn(),
        eq: jest.fn(),
        set: jest.fn(),
        cond: jest.fn(),
        interpolate: jest.fn(),
        View: View,
        Extrapolate: { CLAMP: "clamp" },
        Transition: {
            In: { Type: "in" },
            Out: { Type: "out" },
            Together: { Type: "together" },
        },
        useSharedValue: jest.fn(() => ({ value: 0 })),
        useAnimatedStyle: jest.fn(() => ({})),
        withTiming: jest.fn(),
        withSpring: jest.fn(),
        default: {
            call: jest.fn(),
        },
    };
});

// Mock React Navigation (more complete)
jest.mock("@react-navigation/native", () => {
    return {
        NavigationContainer: ({ children }: { children: any }) => children,
        useNavigation: () => ({
            navigate: jest.fn(),
            goBack: jest.fn(),
            addListener: jest.fn(() => jest.fn()),
            setOptions: jest.fn(),
            isFocused: jest.fn(() => true),
            dispatch: jest.fn(),
        }),
        useRoute: () => ({ params: {} }),
        useFocusEffect: jest.fn(),
        createNavigatorFactory: jest.fn((navigator: any) => () => navigator),
        DefaultTheme: { colors: {} },
    };
});

// Mock React Native Gesture Handler
jest.mock("react-native-gesture-handler", () => ({
    Swipeable: "Swipeable",
    DrawerLayout: "DrawerLayout",
    State: {},
    ScrollView: "ScrollView",
    Slider: "Slider",
    Switch: "Switch",
    TextInput: "TextInput",
    ToolbarAndroid: "ToolbarAndroid",
    ViewPagerAndroid: "ViewPagerAndroid",
    DrawerLayoutAndroid: "DrawerLayoutAndroid",
    WebView: "WebView",
    NativeViewGestureHandler: "NativeViewGestureHandler",
    TapGestureHandler: "TapGestureHandler",
    FlingGestureHandler: "FlingGestureHandler",
    ForceTouchGestureHandler: "ForceTouchGestureHandler",
    LongPressGestureHandler: "LongPressGestureHandler",
    PanGestureHandler: "PanGestureHandler",
    PinchGestureHandler: "PinchGestureHandler",
    RotationGestureHandler: "RotationGestureHandler",
    /* Buttons */
    RawButton: "RawButton",
    BaseButton: "BaseButton",
    RectButton: "RectButton",
    BorderlessButton: "BorderlessButton",
    /* Other */
    FlatList: "FlatList",
    // App's root. Missing here, the App render test only passed because the
    // react-test-renderer call it used before RNTL 14 never flushed the render.
    GestureHandlerRootView: ({ children, ...props }: any) => {
        const React = require("react");
        const { View } = require("react-native");
        return React.createElement(View, props, children);
    },
    gestureHandlerRootHOC: jest.fn(),
    Directions: {},
}));

// Mock React Native Paper
jest.mock("react-native-paper", () => ({
    Provider: ({ children }: { children: any }) => children,
    PaperProvider: ({ children }: { children: any }) => children,
    ThemeProvider: ({ children }: { children: any }) => children,
    Button: ({ children, disabled, ...props }: any) => {
        const React = require("react");
        const { View, Text } = require("react-native");
        return React.createElement(View, {
            ...props,
            accessibilityState: { disabled },
            disabled
        }, React.createElement(Text, null, children));
    },
    IconButton: "IconButton",
    Checkbox: Object.assign((props: any) => {
        const React = require("react");
        const { View } = require("react-native");
        const checked = props.status === "checked";
        return React.createElement(View, {
            ...props,
            accessibilityRole: "checkbox",
            accessible: true,
            accessibilityState: { checked }
        });
    }, { Android: "Checkbox.Android", IOS: "Checkbox.IOS", Item: "Checkbox.Item" }),
    Text: "Text",
    TextInput: "TextInput",
    ActivityIndicator: "ActivityIndicator",
    // WWIcon draws a paper Icon, and the action popups a ProgressBar
    Icon: "Icon",
    ProgressBar: "ProgressBar",
    MD3LightTheme: { colors: {} },
    useTheme: () => ({ colors: {} }),
    Menu: Object.assign(({ children }: { children: any }) => children, { Item: "Menu.Item" }),
    RadioButton: Object.assign("RadioButton", { Group: "RadioButton.Group", Item: "RadioButton.Item" }),
    List: Object.assign("List", { 
        Section: "List.Section", 
        Subheader: "List.Subheader", 
        Item: (props: any) => {
            const React = require("react");
            const { Text, TouchableOpacity } = require("react-native");
            return React.createElement(TouchableOpacity, { 
                onPress: props.onPress,
                testID: props.testID
            }, React.createElement(Text, null, props.title), props.children);
        }, 
        Icon: "List.Icon", 
        Accordion: "List.Accordion" 
    }),
    Divider: "Divider",
    SegmentedButtons: "SegmentedButtons",
    Portal: Object.assign(({ children }: { children: any }) => children, { Host: "Portal.Host" }),
    // A host View carrying the Dialog's props, so a test can read `visible` with
    // getByTestId("dialog"): RNTL 14 has no UNSAFE_getByType. The content renders
    // whether or not it is visible, as before.
    Dialog: Object.assign(({ children, ...props }: any) => {
        const React = require("react");
        const { View } = require("react-native");
        return React.createElement(View, { testID: "dialog", ...props }, children);
    }, {
        // Paper's Dialog.Title draws its children in a Text. A bare host element
        // holding a string fails RNTL 14's "Text strings must be rendered within
        // a <Text> component" check, which React Native itself enforces.
        Title: ({ children, ...props }: any) => {
            const React = require("react");
            const { Text } = require("react-native");
            return React.createElement(Text, props, children);
        },
        Content: "Dialog.Content",
        Actions: "Dialog.Actions",
        ScrollArea: "Dialog.ScrollArea",
    }),
    Card: Object.assign(({ children }: { children: any }) => children, { Title: "Card.Title", Content: ({ children }: { children: any }) => children, Actions: ({ children }: { children: any }) => children }),
    Paragraph: "Paragraph",
    Snackbar: "Snackbar",
    TouchableRipple: ({ children }: { children: any }) => children,
    Switch: "Switch",
    BottomNavigation: {
        SceneMap: jest.fn((obj) => (props: any) => obj[props.route.key](props)),
    },
    adaptNavigationTheme: jest.fn(() => ({ LightTheme: {}, DarkTheme: {} })),
}));

// Mock React Native Paper Dropdown
jest.mock("react-native-paper-dropdown", () => ({
    Dropdown: ({ testID, label, value, disabled, options }: { testID?: string; label?: string; value?: string; disabled?: boolean; options?: any[] }) => {
        const React = require("react");
        const { View, Text, TouchableOpacity } = require("react-native");
        return React.createElement(View, {
            testID,
            accessibilityState: { disabled },
            disabled
        },
            React.createElement(Text, null, label || "Dropdown"),
            React.createElement(Text, null, value || ""),
            options?.map((opt: any) => 
                React.createElement(TouchableOpacity, { 
                    key: opt.value, 
                    onPress: () => {} 
                }, 
                    React.createElement(Text, null, opt.label)
                )
            )
        );
    },
}));

// Mock React Native Keyboard Aware Scroll View
// Mock React Native Keyboard Controller
jest.mock("react-native-keyboard-controller", () => {
    const React = require("react");
    const { View } = require("react-native");
    return {
        KeyboardProvider: ({ children }: { children: any }) => children,
        KeyboardAwareScrollView: ({ children }: { children: any }) => children,
        KeyboardAvoidingView: ({ children }: { children: any }) => children,
        KeyboardStickyView: ({ children }: { children: any }) => React.createElement(View, {}, children),
        useKeyboardHandler: jest.fn(),
    };
});

// Mock Supabase JS Client Factory
jest.mock("@supabase/supabase-js", () => ({
    createClient: jest.fn(() => ({
        auth: {
            getSession: jest.fn(() => Promise.resolve({ data: { session: null }, error: null })),
            getUser: jest.fn(() => Promise.resolve({ data: { user: null }, error: null })),
            onAuthStateChange: jest.fn(() => ({ data: { subscription: { unsubscribe: jest.fn() } } })),
            signInWithPassword: jest.fn(() => Promise.resolve({ data: { user: {}, session: {} }, error: null })),
            signUp: jest.fn(() => Promise.resolve({ data: { user: {}, session: {} }, error: null })),
            signOut: jest.fn(() => Promise.resolve({ error: null })),
            verifyOtp: jest.fn(() => Promise.resolve({ data: { session: null, user: null }, error: null })),
            setSession: jest.fn(() => Promise.resolve({ data: { session: null, user: null }, error: null })),
            updateUser: jest.fn(() => Promise.resolve({ data: { user: null }, error: null })),
        },
        from: jest.fn(() => ({
            select: jest.fn().mockReturnThis(),
            eq: jest.fn().mockReturnThis(),
            neq: jest.fn().mockReturnThis(),
            in: jest.fn().mockReturnThis(),
            order: jest.fn().mockReturnThis(),
            limit: jest.fn().mockReturnThis(),
            is: jest.fn().mockReturnThis(),
            gt: jest.fn().mockReturnThis(),
            single: jest.fn().mockResolvedValue({ data: null, error: null }),
            maybeSingle: jest.fn().mockResolvedValue({ data: null, error: null }),
            insert: jest.fn().mockReturnThis(),
            update: jest.fn().mockReturnThis(),
            upsert: jest.fn().mockReturnThis(),
            delete: jest.fn().mockReturnThis(),
            then: jest.fn((resolve) => resolve({ data: null, error: null })),
        })),
        rpc: jest.fn().mockResolvedValue({ data: null, error: null }),
        removeAllChannels: jest.fn().mockResolvedValue([]),
        channel: jest.fn(() => ({
            subscribe: jest.fn(),
            on: jest.fn().mockReturnThis(),
        })),
    })),
}));

// Mock Supabase Service
jest.mock("../../src/services/supabase", () => {
    const mockClient = {
        auth: {
            getSession: jest.fn(() => Promise.resolve({ data: { session: null }, error: null })),
            getUser: jest.fn(() => Promise.resolve({ data: { user: null }, error: null })),
            onAuthStateChange: jest.fn(() => ({ data: { subscription: { unsubscribe: jest.fn() } } })),
        },
        from: jest.fn(() => ({
            select: jest.fn().mockReturnThis(),
            eq: jest.fn().mockReturnThis(),
            neq: jest.fn().mockReturnThis(),
            in: jest.fn().mockReturnThis(),
            order: jest.fn().mockReturnThis(),
            limit: jest.fn().mockReturnThis(),
            is: jest.fn().mockReturnThis(),
            gt: jest.fn().mockReturnThis(),
            single: jest.fn().mockResolvedValue({ data: null, error: null }),
            maybeSingle: jest.fn().mockResolvedValue({ data: null, error: null }),
            insert: jest.fn().mockReturnThis(),
            update: jest.fn().mockReturnThis(),
            upsert: jest.fn().mockReturnThis(),
            delete: jest.fn().mockReturnThis(),
            then: jest.fn((resolve) => resolve({ data: null, error: null })),
        })),
        rpc: jest.fn().mockResolvedValue({ data: null, error: null }),
        removeAllChannels: jest.fn().mockResolvedValue([]),
    };

    return {
        getSupabaseClient: jest.fn(() => mockClient),
        initializeSupabaseClient: jest.fn(() => Promise.resolve(mockClient)),
        resetSupabaseClient: jest.fn(),
        reconnectSupabase: jest.fn(() => Promise.resolve(mockClient)),
        getCurrentEnvironment: jest.fn(() => null),
    };
});

// Mock NativeEventEmitter
jest.mock("react-native/Libraries/EventEmitter/NativeEventEmitter")

// Mock expo-modules-core
jest.mock("expo-modules-core", () => {
	class EventEmitter {
		addListener = jest.fn(() => ({ remove: jest.fn() }))
		removeListener = jest.fn()
		removeAllListeners = jest.fn()
		emit = jest.fn()
	}
	return {
		EventEmitter,
		LegacyEventEmitter: EventEmitter,
		NativeModule: {},
		ProxyNativeModule: {},
		requireOptionalNativeModule: jest.fn(),
		requireNativeModule: jest.fn(),
		requireNativeViewManager: jest.fn(),
		createPermissionHook: jest.fn(() => () => [null, jest.fn(), jest.fn()]),
		PermissionStatus: {
			GRANTED: "granted",
			UNDETERMINED: "undetermined",
			DENIED: "denied",
		},
		UnavailabilityError: class UnavailabilityError extends Error {
			constructor(moduleName: string, methodName: string) {
				super(`The method or property ${moduleName}.${methodName} is not available on the current platform`);
				this.name = "UnavailabilityError";
			}
		},
	}
})


// Mock react-native-bluetooth-state-manager
jest.mock("react-native-bluetooth-state-manager", () => ({
	getState: jest.fn(() => Promise.resolve("PoweredOn")),
	onStateChange: jest.fn(() => ({ remove: jest.fn() })),
	enable: jest.fn(() => Promise.resolve()),
	disable: jest.fn(() => Promise.resolve()),
	openSettings: jest.fn(),
	EVENT_BLUETOOTH_STATE_CHANGE: "EVENT_BLUETOOTH_STATE_CHANGE",
}))

// Mock react-native-document-picker
jest.mock("react-native-document-picker", () => ({
	pick: jest.fn(),
	pickSingle: jest.fn(),
	types: {},
	isCancel: jest.fn(),
}))

// Mock expo-clipboard
jest.mock("expo-clipboard", () => ({
	setStringAsync: jest.fn(() => Promise.resolve(true)),
	getStringAsync: jest.fn(() => Promise.resolve("")),
}))

// Mock expo-location
jest.mock("expo-location", () => ({
	requestForegroundPermissionsAsync: jest.fn(() => Promise.resolve({ status: "granted" })),
	getCurrentPositionAsync: jest.fn(() => Promise.resolve({
		coords: {
			latitude: 0,
			longitude: 0,
			altitude: 0,
			accuracy: 0,
			altitudeAccuracy: 0,
			heading: 0,
			speed: 0,
		},
		timestamp: Date.now(),
	})),
	installWebGeolocationPolyfill: jest.fn(),
}))

// Mock expo-splash-screen
jest.mock("expo-splash-screen", () => ({
	preventAutoHideAsync: jest.fn(() => Promise.resolve(true)),
	hideAsync: jest.fn(() => Promise.resolve(true)),
}))

// Mock NativePlatformConstantsIOS
jest.mock("react-native/Libraries/Utilities/NativePlatformConstantsIOS", () => ({
    getConstants: () => ({
        forceTouchAvailable: false,
        osVersion: "10.0",
        systemName: "iOS",
        reactNativeVersion: { major: 0, minor: 72, patch: 6 },
    }),
}));




