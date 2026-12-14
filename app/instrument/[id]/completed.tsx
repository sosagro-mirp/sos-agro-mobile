import { useMemo, useState } from "react";
import { StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { useRouter } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import { Check, TriangleAlert } from "lucide-react-native";
import { useInstrumentSurveyStore } from "../../../src/store/useInstrumentSurveyStore";
import { completeRegistrationOffline, confirmLocalFarmer, type RegistrationCompletionOutcome } from "../../../src/lib/registrationCompletion";
import { enqueueConsent } from "../../../src/lib/saveAnchoredConsent";
import { consentRecordStore } from "../../../src/storage/consentRecordStore";
import { farmerCacheStorage } from "../../../src/storage/farmerCache";
import { consentDocumentCacheStorage } from "../../../src/storage/consentDocumentCache";
import { surveyDraftStore } from "../../../src/storage/surveyDraftStore";
import { DocumentCollisionModal } from "../../../src/components/farmers/DocumentCollisionModal";
import { leaveToFarmer } from "../../../src/lib/productorNavigation";
import { Fonts } from "../../../src/theme/fonts";
import { useTheme } from "../../../src/theme/ThemeProvider";
import type { ThemeColors } from "../../../src/theme/colors";

export default function InstrumentCompletedScreen() {
  const router = useRouter();
  // Spec 104 (etapa C): un borrador de campaña heredado se reanuda con el productor
  // de su sesión como contexto, así que también vuelve a la ficha.
  const { instrumentName, surveyId, farmerId: productorFarmerId, registro, reset } =
    useInstrumentSurveyStore();
  // Spec 103 (DM7) — cierre del registro de un productor nuevo desde «Productores».
  const [collision, setCollision] = useState<Extract<RegistrationCompletionOutcome, { kind: 'collision' }> | null>(null);
  const [registroError, setRegistroError] = useState<string | null>(null);
  const [finishing, setFinishing] = useState(false);
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);

  // Encola la constancia ya guardada al aceptar (anclada al S_REG) y abre la ficha.
  const goToFarmer = async (farmerId: string) => {
    if (surveyId) {
      try {
        const record = await consentRecordStore.getBySurveyId(surveyId);
        if (record && record.status === "pending") {
          await enqueueConsent(record.id);
          // La vigencia offline se marca solo con la versión del documento que se
          // aceptó; si la caché ya trae otro documento, la ficha vuelve a ofrecerlo.
          const document = await consentDocumentCacheStorage.get();
          if (document && document.consentDocumentId === record.consentDocumentId) {
            await farmerCacheStorage.recordConsent(farmerId, document.version, record.acceptedAt).catch(() => 0);
          }
        }
      } catch {
        // El consentimiento no bloquea el registro: la ficha lo vuelve a ofrecer.
      }
    }
    reset();
    router.dismissTo("/(tabs)/productores");
    router.push(`/productores/${farmerId}`);
  };

  const finishRegistration = async () => {
    if (!surveyId || finishing) return;
    setFinishing(true);
    setRegistroError(null);
    try {
      const outcome = await completeRegistrationOffline({ registroSurveyId: surveyId });
      if (outcome.kind === "collision") setCollision(outcome);
      else if (outcome.kind === "resolved") await goToFarmer(outcome.farmerId);
      else setRegistroError("No se pudo leer la identidad del productor. Revisa nombre y documento en Borradores.");
    } catch (err) {
      setRegistroError(err instanceof Error ? err.message : "Error al cerrar el registro");
    } finally {
      setFinishing(false);
    }
  };

  const resolveCollision = async (resolution: "same_person" | "separate_person") => {
    if (!collision || !surveyId) return;
    setFinishing(true);
    try {
      const draft = collision.localDraft;
      if (resolution === "separate_person") {
        const confirmed = await confirmLocalFarmer(draft, surveyId);
        setCollision(null);
        await goToFarmer(confirmed.farmerId);
      } else if (draft.collision?.existingFarmerId) {
        // Misma persona: el S_REG queda del productor ya conocido en este dispositivo.
        await surveyDraftStore.setFarmerId(surveyId, draft.collision.existingFarmerId);
        setCollision(null);
        await goToFarmer(draft.collision.existingFarmerId);
      }
    } catch (err) {
      setRegistroError(err instanceof Error ? err.message : "Error al resolver la colisión");
    } finally {
      setFinishing(false);
    }
  };

  const handleContinue = () => {
    if (registro) {
      void finishRegistration();
      return;
    }
    reset();
    // Spec 103 (C6) — el flujo por productor vuelve a la ficha.
    if (productorFarmerId) {
      leaveToFarmer(router, productorFarmerId);
      return;
    }
    router.replace("/");
  };

  return (
    <SafeAreaView style={styles.root}>
      <View style={styles.content}>
        <View style={styles.icon}>
          <Check size={42} color={colors.successFg} strokeWidth={2.8} />
        </View>
        <Text style={styles.title}>Encuesta completada</Text>
        <Text style={styles.subtitle}>{instrumentName}</Text>

        {registroError ? (
          <View style={styles.offlineBanner}>
            <TriangleAlert size={16} color={colors.warningFg} strokeWidth={2.2} />
            <Text style={styles.offlineBannerText}>{registroError}</Text>
          </View>
        ) : null}

        <View style={styles.offlineBanner}>
          <TriangleAlert size={16} color={colors.warningFg} strokeWidth={2.2} />
          <Text style={styles.offlineBannerText}>
            Guardada en el dispositivo. Se envía sola al recuperar conexión.
          </Text>
        </View>
      </View>

      <View style={styles.footer}>
        <TouchableOpacity style={styles.button} onPress={handleContinue} accessibilityRole="button">
          <Text style={styles.buttonText}>
            {registro ? "Ver productor" : productorFarmerId ? "Volver al productor" : "Volver al inicio"}
          </Text>
        </TouchableOpacity>
      </View>

      <DocumentCollisionModal
        visible={!!collision}
        documentId={collision?.documentId ?? ""}
        existingFarmerName={collision?.existingFarmerName ?? ""}
        submittedName={collision?.submittedName ?? ""}
        isLoading={finishing}
        // Sin conexión también se puede: la identidad se confirma contra la caché
        // del dispositivo y el backend la resuelve definitivamente al sincronizar.
        allowSamePerson
        onCorrectDocument={() => setCollision(null)}
        onSamePerson={() => void resolveCollision("same_person")}
        onSeparatePerson={() => void resolveCollision("separate_person")}
        onRequestClose={() => setCollision(null)}
      />
    </SafeAreaView>
  );
}

function createStyles(colors: ThemeColors) {
  return StyleSheet.create({
    root: { flex: 1, backgroundColor: colors.surfaceMuted },
    content: {
      flex: 1,
      justifyContent: "center",
      alignItems: "center",
      paddingHorizontal: 24,
    },
    icon: {
      width: 88,
      height: 88,
      borderRadius: 44,
      backgroundColor: colors.successBg,
      borderWidth: 2,
      borderColor: colors.successFg,
      alignItems: "center",
      justifyContent: "center",
      marginBottom: 24,
    },
    title: {
      fontSize: 24,
      fontFamily: Fonts.extraBold,
      color: colors.textPrimary,
      letterSpacing: -0.3,
      marginBottom: 10,
    },
    subtitle: {
      fontSize: 13,
      fontFamily: Fonts.regular,
      color: colors.textMuted,
      textAlign: "center",
      lineHeight: 20,
      marginBottom: 24,
    },
    offlineBanner: {
      width: "100%",
      flexDirection: "row",
      alignItems: "center",
      gap: 9,
      backgroundColor: colors.warningBg,
      borderRadius: 10,
      paddingHorizontal: 14,
      paddingVertical: 12,
    },
    offlineBannerText: { flex: 1, fontSize: 11.5, fontFamily: Fonts.semiBold, color: colors.warningFg, lineHeight: 16 },
    footer: {
      padding: 14,
      backgroundColor: colors.surface,
      borderTopWidth: 1,
      borderTopColor: colors.border,
    },
    button: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 9,
      backgroundColor: colors.brand,
      borderRadius: 11,
      paddingVertical: 17,
    },
    buttonText: { fontSize: 15.5, fontFamily: Fonts.extraBold, color: colors.brandForeground },
  });
}
