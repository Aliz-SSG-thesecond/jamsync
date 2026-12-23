package expo.modules.jamsyncnetwork

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.net.Inet4Address
import java.net.NetworkInterface

/**
 * Lists usable IPv4 LAN addresses across every active interface. expo-network
 * only reads ConnectivityManager's activeNetwork, which on a phone sharing an
 * Android hotspot is mobile data (or missing), not the hotspot interface.
 */
class JamSyncNetworkModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("JamSyncNetwork")

    AsyncFunction("getLocalAddressesAsync") {
      listLocalAddresses()
    }
  }

  private fun listLocalAddresses(): List<Map<String, String>> {
    val result = mutableListOf<Map<String, String>>()
    val interfaces = try {
      NetworkInterface.getNetworkInterfaces()
    } catch (_: Exception) {
      null
    } ?: return result

    for (networkInterface in interfaces) {
      val name = networkInterface.name ?: continue
      val lower = name.lowercase()
      if (lower == "lo" || lower.startsWith("rmnet") || lower.startsWith("ccmni") || lower.startsWith("tun")) {
        continue
      }
      if (!networkInterface.isUp) continue
      val addresses = try {
        networkInterface.inetAddresses
      } catch (_: Exception) {
        continue
      }
      for (address in addresses) {
        if (address !is Inet4Address) continue
        if (address.isLoopbackAddress || address.isLinkLocalAddress || address.isAnyLocalAddress || address.isMulticastAddress) continue
        val host = address.hostAddress ?: continue
        if (host.startsWith("127.") || host.startsWith("169.254.")) continue
        result.add(mapOf("interfaceName" to name, "address" to host))
      }
    }
    return result
  }
}
