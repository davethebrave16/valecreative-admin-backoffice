import { applicationDefault, getApps, initializeApp, type App } from 'firebase-admin/app'
import { getFirestore, type Firestore } from 'firebase-admin/firestore'
import { getStorage } from 'firebase-admin/storage'
import type { Config } from './config.js'

let app: App | undefined

// firebase-admin picks up FIRESTORE_EMULATOR_HOST / FIREBASE_STORAGE_EMULATOR_HOST on its own;
// against the emulators no credentials are needed, so only the project id is passed.
export const getFirebaseApp = (config: Config): App => {
	if (app) return app
	app =
		getApps()[0] ??
		initializeApp({
			projectId: config.projectId,
			storageBucket: config.storageBucket,
			// Reads the key file named by GOOGLE_APPLICATION_CREDENTIALS (validated in config.ts).
			credential: applicationDefault(),
		})
	return app
}

export const getDb = (config: Config): Firestore => getFirestore(getFirebaseApp(config))

export const getBucket = (config: Config) => getStorage(getFirebaseApp(config)).bucket(config.storageBucket)
