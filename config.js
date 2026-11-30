// Copy the Web app configuration from Firebase Project settings.
export const firebaseConfig = {
  apiKey: "AIzaSyDaIOFjBCtq0UaYabuEagMYw9gzA1KWuvI",
  authDomain: "routeali.firebaseapp.com",
  databaseURL: "https://routeali-default-rtdb.firebaseio.com",
  projectId: "routeali",
  storageBucket: "routeali.firebasestorage.app",
  messagingSenderId: "17553982935",
  appId: "1:17553982935:web:fb5bd36d84b9d49148b792",
  measurementId: "G-XMVWZ78S84"
};

// Use approved HTTPS endpoints that allow requests from your GitHub Pages origin.
// Leave the routing URLs empty to use estimates with coordinates from Excel.
export const routingConfig = {
  geocoderUrl: '',
  routerUrl: '',
  depotCoordinates: {lat: -35.328240, lon: 149.174129}, // Unit 1/12 Lyell St. Source: ACT Government address dataset.
  mapTiles: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
  mapAttribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
};

// Optional. Paste the deployed trackFoodBox HTTPS URL after setting up customer email.
export const trackingEndpoint = '';
