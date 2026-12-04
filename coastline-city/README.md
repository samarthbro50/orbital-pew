# Coastline City Online

A browser-based, social 3D coastal town prototype. Walk the boardwalk, meet locals, sit down for a meal, rest in a hotel room, stop at the fuel shop, and share a room with friends.

## Run locally

```sh
npm install
npm start
```

Open `http://localhost:3000`. To meet a friend, use the same room code and share the invite link from the top bar.

## Controls

- **W A S D** or arrow keys: walk
- **Shift**: jog
- **Drag**: orbit the camera
- **E**: enter, interact, or talk
- **Enter**: open town chat
- **F**: wave
- **Space**: hop
- Mobile: use the on-screen direction pad and action buttons

The 3D scene is built in Three.js and the room server uses Socket.IO. Player names, movement, and room chat are live while the server is running. Room state is temporary and kept in memory; restarting the service clears it. The scene uses low-poly assets and a capped pixel ratio to aim for smooth 60 FPS, depending on the device and browser.

## Notes

This is an original, small-scale free-roam prototype. It is designed around exploring, meeting people, and relaxed activities. The multiplayer room allows up to 16 players and does not require a login. Keep chat friendly and avoid sharing personal details.
